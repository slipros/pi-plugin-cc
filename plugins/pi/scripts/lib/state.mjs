import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const STATE_VERSION = 1;
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";

/** Name of the machine-wide terminal-event log inside the state root. */
const FLEET_EVENTS_FILE_NAME = "fleet-events.jsonl";
const MAX_JOBS = 50;
/** Bounds on the state lock: long enough for a slow disk, short enough to not stall a run. */
const LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS = 5;
const LOCK_OWNER_FILE = "owner.json";
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

export class StateLockTimeoutError extends Error {
  constructor(message, { lockPath = null, timeoutMs = null } = {}) {
    super(message);
    this.name = "StateLockTimeoutError";
    this.code = "STATE_LOCK_TIMEOUT";
    this.lockPath = lockPath;
    this.timeoutMs = timeoutMs;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return { version: STATE_VERSION, jobs: [] };
}

/**
 * Job state lives outside the user's repository, bucketed per workspace so two
 * checkouts of the same project never share job history.
 */
export function resolveStateDir(workspaceRoot) {
  let canonical = workspaceRoot;
  try {
    canonical = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonical = workspaceRoot;
  }

  const slug =
    (path.basename(workspaceRoot) || "workspace")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return path.join(stateRoot(), `${slug}-${hash}`);
}

export function resolveJobsDir(workspaceRoot) {
  return path.join(resolveStateDir(workspaceRoot), JOBS_DIR_NAME);
}

/**
 * The directory every workspace bucket lives under.
 *
 * Under the data home rather than the temp directory: transcripts, prompts and
 * event streams are what a finished run is read by, and on a machine that
 * clears `/tmp` on boot they were gone by the next morning — the log of the run
 * that has to be explained is exactly the one no longer there. The journal
 * (`jobs.db`) already lives here, so both halves of a run's history now age out
 * together, by the eviction rule above rather than by a reboot.
 */
function stateRoot() {
  const dataDir = process.env.CLAUDE_PLUGIN_DATA;
  if (dataDir) {
    return path.join(dataDir, "state");
  }
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "pi-plugin", "state");
}

/**
 * The fleet event log: one line per run that reached a terminal state.
 *
 * Deliberately outside the per-workspace buckets. A supervisor watching for
 * "an agent finished" has to hear about every run on the machine, and the
 * bucket is exactly what it cannot be sure of — a `cd` between two Bash calls
 * files the job under a directory the watcher never looks at. One log, one
 * watcher, no bucket to guess.
 */
export function fleetEventsPath() {
  return path.join(stateRoot(), FLEET_EVENTS_FILE_NAME);
}

/**
 * Every job this machine knows about, across workspaces.
 *
 * State is bucketed per workspace so two checkouts never share history, which
 * also means no single command could ever see the whole fleet: a run started
 * from another repository was invisible here, and the only way to find a
 * forgotten background job was to remember where it was launched from. Each
 * record carries its own `workspaceRoot`, so the buckets can be read as one
 * list without losing where each job belongs.
 *
 * Unreadable buckets are skipped rather than fatal — a half-written state file
 * in some other workspace must not break a status call in this one.
 */
export function listJobsEverywhere() {
  const root = stateRoot();
  let buckets = [];
  try {
    buckets = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }

  const jobs = [];
  for (const bucket of buckets) {
    const stateFile = path.join(root, bucket.name, STATE_FILE_NAME);
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      for (const job of Array.isArray(parsed.jobs) ? parsed.jobs : []) {
        jobs.push({ ...job, bucket: bucket.name });
      }
    } catch {
      continue;
    }
  }
  return jobs;
}

export function listUnreadableStateBuckets() {
  const root = stateRoot();
  let buckets = [];
  try {
    buckets = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }

  const unreadable = [];
  for (const bucket of buckets) {
    const stateFile = path.join(root, bucket.name, STATE_FILE_NAME);
    if (!fs.existsSync(stateFile)) {
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.jobs)) {
        unreadable.push(bucket.name);
      }
    } catch {
      unreadable.push(bucket.name);
    }
  }
  return unreadable;
}

/**
 * Job state holds transcripts, prompts and full command lines, and it lives in
 * a world-readable temp directory. 0700 keeps it to its owner; on a shared
 * machine the default 0755 handed all of it to anyone who could `cat`.
 */
const STATE_DIR_MODE = 0o700;

export function ensureStateDir(workspaceRoot) {
  fs.mkdirSync(resolveJobsDir(workspaceRoot), { recursive: true, mode: STATE_DIR_MODE });
  // `mode` only applies to directories this call creates, and umask can trim it
  // further; tightening explicitly also fixes directories made by older
  // versions, which were left readable by everyone on the machine.
  for (const directory of [resolveStateDir(workspaceRoot), resolveJobsDir(workspaceRoot)]) {
    try {
      fs.chmodSync(directory, STATE_DIR_MODE);
    } catch {
      // Not ours to tighten (someone else created it first) — the run goes on.
    }
  }
}

export function resolveStateFile(workspaceRoot) {
  return path.join(resolveStateDir(workspaceRoot), STATE_FILE_NAME);
}

export function resolveJobFile(workspaceRoot, jobId) {
  return path.join(resolveJobsDir(workspaceRoot), `${jobId}.json`);
}

export function resolveJobLogFile(workspaceRoot, jobId) {
  return path.join(resolveJobsDir(workspaceRoot), `${jobId}.log`);
}

/**
 * Where a detached background run sends its own stdout and stderr. Separate
 * from the job log: this file holds whatever the process says before (or
 * instead of) becoming a tracked job, which is exactly what has to be readable
 * when a background start fails.
 */
export function resolveDetachedLogFile(workspaceRoot, jobId) {
  return path.join(resolveJobsDir(workspaceRoot), `${jobId}.detached.log`);
}

/** Raw pi event stream for a job, replayed by `watch`. */
export function eventsPath(workspaceRoot, jobId) {
  return path.join(resolveJobsDir(workspaceRoot), `${jobId}.events.jsonl`);
}

/**
 * The task text handed to a detached background run.
 *
 * A background start re-executes this file in a child whose stdin is closed, so
 * anything the caller piped in exists only in the parent. Writing it here is
 * what carries it across the handoff; the child consumes the file and deletes
 * it, and the eviction sweep clears whatever a killed child left behind.
 */
export function resolvePromptFile(workspaceRoot, jobId) {
  return path.join(resolveJobsDir(workspaceRoot), `${jobId}.prompt.txt`);
}

/**
 * Read the job list.
 *
 * `readable: false` means the file exists but could not be parsed — which is
 * not the same as "there are no jobs", and the difference matters: treating a
 * half-written file as an empty list is what made a concurrent writer delete
 * every other job's results.
 */
export function loadState(workspaceRoot) {
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return { ...defaultState(), readable: true };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.jobs)) {
      return { ...defaultState(), readable: false };
    }
    return { version: STATE_VERSION, jobs: parsed.jobs, readable: true };
  } catch {
    return { ...defaultState(), readable: false };
  }
}

function removeIfExists(filePath, fsImpl = fs) {
  if (!filePath) {
    return;
  }
  try {
    if (fsImpl === fs || typeof fsImpl.unlinkSync === "function") {
      fsImpl.unlinkSync(filePath);
    } else {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Best effort cleanup; a stale artifact must never break a command.
  }
}

export function saveState(workspaceRoot, state, { evict = true, previousState = null } = {}) {
  const previous = previousState && previousState.readable ? previousState : loadState(workspaceRoot);
  if (!previous.readable) {
    throw new Error(
      `Refusing to overwrite unreadable or corrupted state file: ${resolveStateFile(workspaceRoot)}`
    );
  }
  ensureStateDir(workspaceRoot);

  const jobs = [...(state.jobs ?? [])]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);

  // Evicting means deleting another job's results, so it only happens when the
  // list it is compared against was read intact and the write is not a partial
  // view. A caller that could not read the previous state skips eviction: the
  // worst case is a stale file left behind, against losing a live job's output.
  if (evict && previous.readable) {
    const retained = new Set(jobs.map((job) => job.id));
    for (const job of previous.jobs) {
      if (retained.has(job.id)) {
        continue;
      }
      removeIfExists(resolveJobFile(workspaceRoot, job.id));
      removeIfExists(job.logFile);
      removeIfExists(resolveDetachedLogFile(workspaceRoot, job.id));
      removeIfExists(eventsPath(workspaceRoot, job.id));
      removeIfExists(inboxPathFor(workspaceRoot, job.id));
      removeIfExists(resolvePromptFile(workspaceRoot, job.id));
    }
  }

  const next = { version: STATE_VERSION, jobs };
  writeFileAtomic(resolveStateFile(workspaceRoot), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Companion file of a job, named the way lib/inbox.mjs expects it. */
function inboxPathFor(workspaceRoot, jobId) {
  return path.join(resolveJobsDir(workspaceRoot), `${jobId}.inbox.jsonl`);
}

/**
 * Write through a temporary file in the same directory, fsync, then rename.
 *
 * `writeFileSync` truncates first, so a reader that arrives mid-write sees a
 * broken file; rename after fsync is atomic and durable, so a reader sees
 * either the intact old content or the intact new content.
 */
export function writeFileAtomic(filePath, contents, { fsImpl = fs } = {}) {
  sweepStaleTemporaries(filePath);
  const nonce = randomBytes(6).toString("hex");
  const temporary = `${filePath}.${process.pid}.${Date.now()}.${nonce}.tmp`;
  let fd = null;
  try {
    fd = fsImpl.openSync(temporary, "wx", 0o600);
    const buffer = Buffer.from(contents, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      offset += fsImpl.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
    fsImpl.renameSync(temporary, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {
        // Ignore close errors while cleaning up the failed temp write.
      }
    }
    removeIfExists(temporary, fsImpl);
    throw error;
  }
}

/** Sleep without going async: every state write is on a synchronous path. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isOwnerPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readLockOwner(lockPath, fsImpl = fs) {
  try {
    const ownerPath = path.join(lockPath, LOCK_OWNER_FILE);
    const parsed = JSON.parse(fsImpl.readFileSync(ownerPath, "utf8"));
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function removeEmptyDirIfMatchingIno(dirPath, expectedIno, fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(dirPath);
    if (expectedIno != null && stat.ino !== expectedIno) {
      return false;
    }
    if (readLockOwner(dirPath, fsImpl) !== null) {
      return false;
    }
    if (fsImpl.readdirSync(dirPath).length > 0) {
      return false;
    }
    fsImpl.rmdirSync(dirPath);
    return true;
  } catch {
    return false;
  }
}

function writeLockOwnerExclusive(lockPath, owner, expectedIno = null, fsImpl = fs) {
  const ownerPath = path.join(lockPath, LOCK_OWNER_FILE);
  const tmpPath = path.join(lockPath, `owner.${process.pid}.${owner.nonce}.tmp`);
  try {
    if (expectedIno != null && fsImpl.statSync(lockPath).ino !== expectedIno) {
      return { ok: false, reason: "reclaimed" };
    }
    fsImpl.writeFileSync(tmpPath, `${JSON.stringify(owner)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (expectedIno != null && fsImpl.statSync(lockPath).ino !== expectedIno) {
      return { ok: false, reason: "reclaimed" };
    }
    // linkSync fails with EEXIST rather than overwriting another holder's owner.json
    // if lockPath was reclaimed and re-acquired while we stalled after mkdirSync.
    fsImpl.linkSync(tmpPath, ownerPath);
    if (expectedIno != null && fsImpl.statSync(lockPath).ino !== expectedIno) {
      if (readLockOwner(lockPath, fsImpl)?.nonce === owner.nonce) {
        removeIfExists(ownerPath);
      }
      return { ok: false, reason: "reclaimed" };
    }
    return { ok: true, reason: null };
  } catch (error) {
    if (error?.code === "EEXIST" || error?.code === "ENOENT") {
      return { ok: false, reason: error.code };
    }
    throw error;
  } finally {
    removeIfExists(tmpPath);
  }
}

function removeOwnedLockDir(lockPath, expectedNonce, fsImpl = fs) {
  const current = readLockOwner(lockPath, fsImpl);
  if (!current || current.nonce !== expectedNonce) {
    return false;
  }
  let dirIno;
  try {
    dirIno = fsImpl.statSync(lockPath).ino;
  } catch {
    return false;
  }
  const stillOwned = () =>
    fsImpl.statSync(lockPath).ino === dirIno &&
    readLockOwner(lockPath, fsImpl)?.nonce === expectedNonce;
  const unlinkEntry = (entry) => {
    try {
      fsImpl.unlinkSync(path.join(lockPath, entry));
      return true;
    } catch (error) {
      return error?.code === "ENOENT";
    }
  };
  try {
    for (const entry of fsImpl.readdirSync(lockPath)) {
      if (entry.startsWith("owner.") && entry.endsWith(".tmp")) {
        if (!stillOwned() || !unlinkEntry(entry)) {
          return false;
        }
      }
    }
    if (!stillOwned() || !unlinkEntry(LOCK_OWNER_FILE)) {
      return false;
    }
    if (fsImpl.statSync(lockPath).ino !== dirIno) {
      return false;
    }
    fsImpl.rmdirSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function removeOwnerlessStaleDir(dirPath, staleMs, expectedIno, fsImpl = fs, guard = null) {
  try {
    const stat = fsImpl.statSync(dirPath);
    if (stat.ino !== expectedIno || Date.now() - stat.mtimeMs <= staleMs) {
      return false;
    }
    if (readLockOwner(dirPath, fsImpl) !== null) {
      return false;
    }
    const orphanTemps = [];
    for (const entry of fsImpl.readdirSync(dirPath)) {
      const match = /^owner\.(\d+)\.[0-9a-f]+\.tmp$/.exec(entry);
      if (!match) {
        return false;
      }
      const pid = Number(match[1]);
      if (isOwnerPidAlive(pid)) {
        return false;
      }
      const entryPath = path.join(dirPath, entry);
      const entryStat = fsImpl.statSync(entryPath);
      if (Date.now() - entryStat.mtimeMs <= staleMs) {
        return false;
      }
      orphanTemps.push(entryPath);
    }
    if (guard && !guard()) {
      return false;
    }
    const recheck = fsImpl.statSync(dirPath);
    if (recheck.ino !== expectedIno || Date.now() - recheck.mtimeMs <= staleMs || readLockOwner(dirPath, fsImpl) !== null) {
      return false;
    }
    for (const tmpPath of orphanTemps) {
      removeIfExists(tmpPath);
    }
    if (guard && !guard()) {
      return false;
    }
    if (fsImpl.statSync(dirPath).ino !== expectedIno || readLockOwner(dirPath, fsImpl) !== null) {
      return false;
    }
    fsImpl.rmdirSync(dirPath);
    return true;
  } catch {
    return false;
  }
}

function tryReclaimStaleLock(lockPath, staleMs, fsImpl = fs) {
  const reclaimPath = `${lockPath}.reclaim`;
  let stat;
  try {
    stat = fsImpl.statSync(lockPath);
  } catch {
    return false;
  }
  if (Date.now() - stat.mtimeMs <= staleMs) {
    return false;
  }
  const initialOwner = readLockOwner(lockPath, fsImpl);
  if (initialOwner && isOwnerPidAlive(initialOwner.pid)) {
    return false;
  }

  const reclaimNonce = randomBytes(8).toString("hex");
  let reclaimHeld = false;
  try {
    fsImpl.mkdirSync(reclaimPath);
    let reclaimIno = null;
    try {
      reclaimIno = fsImpl.statSync(reclaimPath).ino;
      const wrote = writeLockOwnerExclusive(
        reclaimPath,
        { pid: process.pid, nonce: reclaimNonce, acquiredAt: nowIso() },
        reclaimIno,
        fsImpl
      );
      if (!wrote.ok) {
        return false;
      }
      reclaimHeld = true;
    } catch {
      if (reclaimIno !== null) {
        removeEmptyDirIfMatchingIno(reclaimPath, reclaimIno, fsImpl);
      }
      return false;
    }
  } catch {
    const reclaimStaleMs = Math.max(staleMs * 2, 1000);
    try {
      const reclaimStat = fsImpl.statSync(reclaimPath);
      if (Date.now() - reclaimStat.mtimeMs > reclaimStaleMs) {
        const reclaimOwner = readLockOwner(reclaimPath, fsImpl);
        if (reclaimOwner) {
          if (!isOwnerPidAlive(reclaimOwner.pid)) {
            removeOwnedLockDir(reclaimPath, reclaimOwner.nonce, fsImpl);
          }
        } else {
          removeOwnerlessStaleDir(reclaimPath, reclaimStaleMs, reclaimStat.ino, fsImpl);
        }
      }
    } catch {
      // Another reclaimer released it or it is busy.
    }
    return false;
  }

  try {
    const stillOwnsReclaim = () => readLockOwner(reclaimPath, fsImpl)?.nonce === reclaimNonce;
    if (!stillOwnsReclaim()) {
      return false;
    }
    let confirmedStat;
    try {
      confirmedStat = fsImpl.statSync(lockPath);
    } catch {
      return false;
    }
    if (Date.now() - confirmedStat.mtimeMs <= staleMs || confirmedStat.ino !== stat.ino) {
      return false;
    }
    const confirmedOwner = readLockOwner(lockPath, fsImpl);
    if (!confirmedOwner) {
      // Ownerless stale dir (crashed between mkdirSync and writing owner.json,
      // potentially leaving an orphaned owner.<pid>.<nonce>.tmp behind).
      if (!initialOwner) {
        return removeOwnerlessStaleDir(lockPath, staleMs, stat.ino, fsImpl, stillOwnsReclaim);
      }
      return false;
    }
    if (isOwnerPidAlive(confirmedOwner.pid)) {
      return false;
    }
    if (!initialOwner || confirmedOwner.nonce !== initialOwner.nonce) {
      return false;
    }
    if (!stillOwnsReclaim()) {
      return false;
    }
    return removeOwnedLockDir(lockPath, initialOwner.nonce, fsImpl);
  } catch {
    return false;
  } finally {
    if (reclaimHeld) {
      removeOwnedLockDir(reclaimPath, reclaimNonce, fsImpl);
    }
  }
}

/**
 * Run `fn` while holding the state lock.
 *
 * `mkdir` is atomic on every platform that matters, which makes it the cheapest
 * mutex available to a short-lived CLI process. Each holder records its `pid`
 * and a cryptographic `nonce` inside the lock directory so a live owner is
 * never evicted and neither stale reclamation nor `finally` can remove another
 * process's lock. On timeout, `StateLockTimeoutError` is thrown and `fn` is
 * never invoked.
 */
export function withStateLock(
  workspaceRoot,
  fn,
  { timeoutMs = LOCK_TIMEOUT_MS, pollMs = LOCK_POLL_MS, staleMs = LOCK_TIMEOUT_MS, fsImpl = fs } = {}
) {
  ensureStateDir(workspaceRoot);
  const lockPath = `${resolveStateFile(workspaceRoot)}.lock`;
  const deadline = Date.now() + timeoutMs;
  const nonce = randomBytes(16).toString("hex");
  let held = false;

  while (Date.now() < deadline) {
    try {
      fsImpl.mkdirSync(lockPath);
      let dirIno = null;
      let acquired = false;
      try {
        dirIno = fsImpl.statSync(lockPath).ino;
        const wrote = writeLockOwnerExclusive(
          lockPath,
          { pid: process.pid, nonce, acquiredAt: nowIso() },
          dirIno,
          fsImpl
        );
        acquired = wrote.ok;
      } catch (error) {
        if (dirIno !== null) {
          removeEmptyDirIfMatchingIno(lockPath, dirIno, fsImpl);
        }
        throw error;
      }
      if (!acquired) {
        sleepSync(pollMs + Math.floor(Math.random() * Math.max(1, pollMs)));
        continue;
      }
      held = true;
      break;
    } catch (error) {
      if (error?.code && error.code !== "EEXIST") {
        throw error;
      }
      if (tryReclaimStaleLock(lockPath, staleMs, fsImpl)) {
        continue;
      }
      // Small random jitter breaks lock-step starvation when multiple CLI
      // processes contend in tight loops.
      sleepSync(pollMs + Math.floor(Math.random() * Math.max(1, pollMs)));
    }
  }

  if (!held) {
    throw new StateLockTimeoutError(
      `Timed out acquiring state lock ${lockPath} after ${timeoutMs}ms.`,
      { lockPath, timeoutMs }
    );
  }

  // `fn` is strictly synchronous, so no timer heartbeat can fire while it runs;
  // live holders are protected from stale reclamation by `isOwnerPidAlive`.
  try {
    const result = fn(true);
    if (result !== null && (typeof result === "object" || typeof result === "function") && typeof result.then === "function") {
      throw new TypeError("withStateLock callback must be synchronous (returned a Promise/thenable).");
    }
    return result;
  } finally {
    removeOwnedLockDir(lockPath, nonce, fsImpl);
  }
}

/** Leftovers from a process killed between writing and renaming. */
function sweepStaleTemporaries(filePath) {
  try {
    const dir = path.dirname(filePath);
    const prefix = `${path.basename(filePath)}.`;
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith(prefix) || !entry.endsWith(".tmp")) {
        continue;
      }
      const candidate = path.join(dir, entry);
      if (Date.now() - fs.statSync(candidate).mtimeMs > LOCK_TIMEOUT_MS * 10) {
        fs.unlinkSync(candidate);
      }
    }
  } catch {
    // Housekeeping only.
  }
}

function applyTerminalGuard(baseline, next, patch = null) {
  if (!baseline || !TERMINAL_STATUSES.has(baseline.status)) {
    return next;
  }
  const guarded = { ...next };
  const patchStatus = patch?.status;
  const patchHasTerminalStatus = patchStatus !== undefined && TERMINAL_STATUSES.has(patchStatus);
  // Preserve the PROP-06(a) terminal lattice: `completed` strictly wins over
  // `failed` / `cancelled`, and delayed non-terminal progress updates never
  // roll back status/phase/completedAt/pid/usage/errorMessage on any terminal record.
  const blockCompletedOverride =
    baseline.status === "completed" && patchStatus !== "completed";
  const blockNonTerminalRollback =
    !TERMINAL_STATUSES.has(guarded.status) || !patchHasTerminalStatus;
  if (blockCompletedOverride || blockNonTerminalRollback) {
    guarded.status = baseline.status;
    if (baseline.phase !== undefined) {
      guarded.phase = baseline.phase;
    }
    if (baseline.completedAt !== undefined) {
      guarded.completedAt = baseline.completedAt;
    }
    if (baseline.pid !== undefined) {
      guarded.pid = baseline.pid;
    }
    if (baseline.usage !== undefined) {
      guarded.usage = baseline.usage;
    } else {
      delete guarded.usage;
    }
    if (baseline.errorMessage !== undefined) {
      guarded.errorMessage = baseline.errorMessage;
    } else {
      delete guarded.errorMessage;
    }
  } else if (baseline.completedAt !== undefined && !guarded.completedAt) {
    guarded.completedAt = baseline.completedAt;
  }
  return guarded;
}

export function updateState(workspaceRoot, mutate, lockOptions = undefined) {
  ensureStateDir(workspaceRoot);
  return withStateLock(
    workspaceRoot,
    (held) => {
      const state = loadState(workspaceRoot);
      if (!state.readable) {
        throw new Error(
          `Refusing to update unreadable or corrupted state file: ${resolveStateFile(workspaceRoot)}`
        );
      }
      const previousState = { readable: true, jobs: [...state.jobs] };
      mutate(state);
      return saveState(workspaceRoot, state, { evict: held, previousState });
    },
    lockOptions
  );
}

/**
 * Update both `state.json` and the job's individual JSON file under one
 * `withStateLock` critical section, preserving terminal records against late
 * non-terminal updates and failing closed if `state.json` is corrupted or the
 * lock times out.
 */
export function updateJobRecord(
  workspaceRoot,
  jobId,
  patchOrMutator,
  { statePatch = null, createJobFile = false, lockOptions = undefined } = {}
) {
  ensureStateDir(workspaceRoot);
  return withStateLock(
    workspaceRoot,
    () => {
      const state = loadState(workspaceRoot);
      if (!state.readable) {
        throw new Error(
          `Refusing to update unreadable or corrupted state file: ${resolveStateFile(workspaceRoot)}`
        );
      }
      const previousState = { readable: true, jobs: [...state.jobs] };
      const stateIndex = state.jobs.findIndex((job) => job.id === jobId);
      const stateEntry = stateIndex === -1 ? null : state.jobs[stateIndex];
      const jobFile = resolveJobFile(workspaceRoot, jobId);
      const fileExists = fs.existsSync(jobFile);
      const fileEntry = fileExists ? readJobFile(jobFile) : null;

      const terminalBaseline = TERMINAL_STATUSES.has(stateEntry?.status)
        ? stateEntry
        : TERMINAL_STATUSES.has(fileEntry?.status)
          ? fileEntry
          : null;

      const current = fileEntry ?? stateEntry ?? { id: jobId };
      const patch =
        typeof patchOrMutator === "function" ? patchOrMutator(current) : (patchOrMutator ?? {});
      const timestamp = nowIso();

      const rawStatePatch = statePatch ?? patch;
      const nextStateBase = stateEntry ?? { createdAt: timestamp, id: jobId };
      const nextStateEntry = {
        ...applyTerminalGuard(
          terminalBaseline ?? stateEntry,
          {
            ...nextStateBase,
            ...rawStatePatch,
            id: jobId
          },
          rawStatePatch
        ),
        updatedAt: timestamp
      };
      if (stateIndex === -1) {
        state.jobs.unshift(nextStateEntry);
      } else {
        state.jobs[stateIndex] = nextStateEntry;
      }

      let nextFileEntry = fileEntry;
      if (createJobFile || fileExists) {
        const nextFileBase = fileEntry ?? stateEntry ?? { createdAt: timestamp, id: jobId };
        nextFileEntry = applyTerminalGuard(
          terminalBaseline ?? fileEntry,
          {
            ...nextFileBase,
            ...patch,
            id: jobId
          },
          patch
        );
      }

      // Commit state.json before jobFile so a write failure (e.g. ENOSPC) on
      // state.json never leaves jobFile falsely ahead of state.json.
      const savedState = saveState(workspaceRoot, state, { evict: true, previousState });
      if (createJobFile || fileExists) {
        writeFileAtomic(jobFile, `${JSON.stringify(nextFileEntry, null, 2)}\n`);
      }
      return { state: savedState, stateJob: nextStateEntry, job: nextFileEntry ?? nextStateEntry };
    },
    lockOptions
  );
}

export function upsertJob(workspaceRoot, patch) {
  return updateState(workspaceRoot, (state) => {
    const timestamp = nowIso();
    const index = state.jobs.findIndex((job) => job.id === patch.id);
    if (index === -1) {
      state.jobs.unshift({ createdAt: timestamp, updatedAt: timestamp, ...patch });
      return;
    }
    state.jobs[index] = {
      ...applyTerminalGuard(state.jobs[index], { ...state.jobs[index], ...patch }, patch),
      updatedAt: timestamp
    };
  });
}

export function listJobs(workspaceRoot) {
  return loadState(workspaceRoot).jobs;
}

export function generateJobId(prefix = "pi") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function writeJobFile(workspaceRoot, jobId, payload) {
  ensureStateDir(workspaceRoot);
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}
