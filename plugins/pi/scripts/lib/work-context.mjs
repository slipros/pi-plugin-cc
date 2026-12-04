import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { nowIso, withStateLock, writeFileAtomic } from "./state.mjs";
import { cleanupWorktrees } from "./worktrees.mjs";

/**
 * What the work is, as opposed to where the shell happens to be.
 *
 * A workspace is not an identifier of work: one checkout is shared by two
 * sessions, two epics and a standalone task at the same time, and every rule
 * that used to answer "which work is this?" from `cwd` plus file mtimes picked
 * whichever neighbour was touched last. The consequences were all silent —
 * another work's finished job treated as this one's answer, a question written
 * into a stranger's tracking map, a commit carrying somebody else's edits.
 *
 * So the work is written down once, explicitly, and everything else reads it:
 * `workId` in the environment of a run, `workId` in the job record, `workId` on
 * the fleet event, and a session binding file that survives a restart. Gates may
 * propose a work; only an explicit bind adopts one.
 *
 * The store lives in the agents home rather than the plugin's state root because
 * the readers are not all pi: the Claude Code side reads the same files through
 * `work_context.py`, and the shell fallbacks of the gates read the binding file
 * with `head`/`sed` alone. One layout, three readers, no daemon.
 */

const WORK_VERSION = 1;

/** Harness whose session this is. Two harnesses can share one machine and one repo. */
export const HARNESS_ENV = "PI_COMPANION_HARNESS";
/** Explicit work for this process tree; outranks the session binding. */
export const WORK_ID_ENV = "PI_COMPANION_WORK_ID";
/** Session of the calling harness — the owner identity, not the child pi session. */
export const OWNER_SESSION_ENV = "PI_COMPANION_SESSION_ID";

/**
 * An owner whose pid is gone is a dead owner, whatever its heartbeat says: the
 * heartbeat only exists for the case where two machines share the store over a
 * network filesystem and `kill(0)` cannot answer.
 */
const HEARTBEAT_MARGIN_MS = 10 * 60 * 1000;

const KIND_EPIC = "epic";
const KIND_WORK = "work";
export const WORK_KINDS = new Set([KIND_EPIC, KIND_WORK]);

export class WorkContextError extends Error {
  constructor(message, { code = "work-context" } = {}) {
    super(message);
    this.name = "WorkContextError";
    this.code = code;
  }
}

/**
 * The agents home: `AGENTS_HOME` → `$XDG_DATA_HOME/agents` → `~/.agents`.
 *
 * The same order `agents_home()` in the llm-workflow library uses. It is
 * duplicated here on purpose — a shared path computed in two places is a
 * contract, and the alternative (shelling out to python from the plugin) makes
 * the plugin unusable on a machine without an interpreter.
 */
export function agentsHome(env = process.env) {
  if (env.AGENTS_HOME) {
    return env.AGENTS_HOME;
  }
  if (env.XDG_DATA_HOME) {
    return path.join(env.XDG_DATA_HOME, "agents");
  }
  return path.join(os.homedir(), ".agents");
}

export function workPaths(env = process.env) {
  // `WORK_CONTEXT_DIR` comes first, and deliberately: it is the rung the Claude
  // Code side, the gates and every test fixture use to point the store somewhere
  // disposable. Without it a `pia` run under a fixture writes into the owner's
  // real records — the one thing a test must never do.
  const root = env.WORK_CONTEXT_DIR || path.join(agentsHome(env), "work-context");
  return {
    root,
    works: path.join(root, "works"),
    sessions: path.join(root, "sessions"),
    locks: path.join(root, "locks")
  };
}

/**
 * Deterministic id: the same work always hashes to the same id.
 *
 * Not random, because `create` runs in every session that starts work: a random
 * id would give one work two records and split its job list in two. Derived from
 * the canonical root path plus the kind, so an epic and a standalone task never
 * collide on a shared directory either.
 */
export function workIdFor({ kind, root }) {
  const canonical = realpathOrSelf(root);
  const hash = createHash("sha256").update(`${kind}\u0000${canonical}`).digest("hex").slice(0, 8);
  const slug =
    (path.basename(canonical) || "work")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "") || "work";
  return `${kind === KIND_EPIC ? "epic" : "work"}-${slug}-${hash}`;
}

/**
 * The canonical form of a path that may not exist yet.
 *
 * `realpathSync` fails on a missing directory, and falling back to
 * `path.resolve` there made the id of the same work differ before and after its
 * root was created — `/var/…` on one call, `/private/var/…` on the next, two
 * records for one work. So the nearest existing ancestor is canonicalised and
 * the rest is appended as it is.
 */
function realpathOrSelf(target) {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    const parent = path.dirname(absolute);
    if (parent === absolute) {
      return absolute;
    }
    return path.join(realpathOrSelf(parent), path.basename(absolute));
  }
}

/**
 * Binding file name for one session of one harness.
 *
 * Format is a contract, not an implementation detail: the gates read this file
 * with `sed`/`head` when python3 is missing, exactly as they read `session-pins`
 * today. Three lines — workId, kind, root — and nothing that needs a parser.
 */
export function bindingPath({ harness, session, env = process.env }) {
  const safe = String(session ?? "").replace(/[^A-Za-z0-9._-]/g, "_") || "nosession";
  return path.join(workPaths(env).sessions, `${String(harness || "pi").replace(/[^A-Za-z0-9._-]/g, "_")}-${safe}`);
}

/**
 * Где лежит привязка этой сессии — независимо от того, кто её записал.
 *
 * Файл назван `<харнесс>-<сессия>`, и харнесс в этом имени — метка автора
 * записи, а не условие чтения: сессия, начатая в Claude Code и заведённая
 * через `pia work create`, лежит как `pi-<id>`, а гейты ищут `claude-<id>` —
 * и весь контекст молча выключался. Идентификатор сессии уникален, поэтому
 * точное имя пробуется первым, а дальше ищется любая привязка с этой сессией.
 */
export function bindingFileFor({ harness, session, env = process.env } = {}) {
  if (!session) {
    return null;
  }
  const exact = bindingPath({ harness, session, env });
  if (fs.existsSync(exact)) {
    return exact;
  }
  const safe = String(session).replace(/[^A-Za-z0-9._-]/g, "_") || "nosession";
  let names;
  try {
    names = fs.readdirSync(workPaths(env).sessions);
  } catch {
    return null;
  }
  const match = names.filter((name) => name.endsWith(`-${safe}`)).sort()[0];
  return match ? path.join(workPaths(env).sessions, match) : null;
}

export function workFile(workId, env = process.env) {
  return path.join(workPaths(env).works, `${String(workId).replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

function ensureDirs(env = process.env) {
  const paths = workPaths(env);
  for (const directory of [paths.root, paths.works, paths.sessions, paths.locks]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
}

/**
 * Read one work record.
 *
 * `corrupt` is reported rather than swallowed: a half-written or hand-edited
 * record must produce a diagnostic, never a fallback to some neighbouring work.
 * That fallback is precisely the defect this store replaces.
 */
export function readWork(workId, env = process.env) {
  if (!workId) {
    return { work: null, corrupt: false };
  }
  const file = workFile(workId, env);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { work: null, corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.workId !== workId) {
      return { work: null, corrupt: true, file };
    }
    return { work: normalize(parsed), corrupt: false, file };
  } catch {
    return { work: null, corrupt: true, file };
  }
}

function normalize(record) {
  return {
    version: record.version ?? WORK_VERSION,
    workId: record.workId,
    kind: record.kind === KIND_EPIC ? KIND_EPIC : KIND_WORK,
    root: record.root ?? null,
    workspaceRoot: record.workspaceRoot ?? null,
    mergeRequest: record.mergeRequest ?? null,
    spec: record.spec ?? null,
    title: record.title ?? null,
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
    lifecycle: record.lifecycle ?? "active",
    owner: record.owner ?? null,
    sessions: Array.isArray(record.sessions) ? [...record.sessions] : [],
    repos: Array.isArray(record.repos) ? [...record.repos] : [],
    jobIds: Array.isArray(record.jobIds) ? [...record.jobIds] : []
  };
}

export function loadWork(workId, env = process.env) {
  const { work, corrupt, file } = readWork(workId, env);
  if (corrupt) {
    throw new WorkContextError(
      `The work record ${file} is unreadable, so this session cannot tell whose work "${workId}" is. ` +
        "No neighbouring work was substituted. Inspect the file, or start a clean work with `work create`.",
      { code: "corrupt" }
    );
  }
  return work;
}

function writeWork(work, env = process.env) {
  ensureDirs(env);
  const next = { ...work, version: WORK_VERSION, updatedAt: nowIso() };
  writeFileAtomic(workFile(next.workId, env), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * Read-modify-write of one record under its own lock.
 *
 * Two sessions registering their jobs at the same moment is the ordinary case,
 * not the exception: without the lock the slower writer overwrites the faster
 * one's `jobIds` and the work silently forgets a live run.
 */
export function mutateWork(workId, mutate, env = process.env) {
  ensureDirs(env);
  const lock = path.join(workPaths(env).locks, `${String(workId).replace(/[^A-Za-z0-9._-]/g, "_")}.lock`);
  let result = null;
  withStateLock(lock, (held) => {
    // No lock, no mutation: `withStateLock` reports a holder it could not
    // outlast, and running the section anyway is what let two `claim`s both see
    // "no owner" and both write themselves in.
    if (!held) {
      return;
    }
    const current = loadWork(workId, env);
    if (!current) {
      throw new WorkContextError(`No work record "${workId}".`, { code: "unknown" });
    }
    const patched = mutate(normalize(current));
    result = writeWork(patched, env);
  });
  if (result === null) {
    throw new WorkContextError(
      `The work record "${workId}" is locked by another process and did not become available.`,
      { code: "locked" }
    );
  }
  return result;
}

/**
 * Create the work, or return the one that already exists for this root.
 *
 * Idempotent by construction: a restarted session, a resumed epic and a retried
 * command all land on the same id instead of splitting the job history.
 */
export function createWork(
  { kind = KIND_WORK, root, title = null, spec = null, repos = [], harness = "pi", session = null, workspaceRoot = null } = {},
  env = process.env
) {
  if (!WORK_KINDS.has(kind)) {
    throw new WorkContextError(`Unknown work kind "${kind}" — expected one of ${[...WORK_KINDS].join(", ")}.`);
  }
  if (!root) {
    throw new WorkContextError("A work needs a root: the directory its artifacts belong to.");
  }
  const absolute = path.resolve(root);
  const workId = workIdFor({ kind, root: absolute });
  const existing = loadWork(workId, env);
  if (existing) {
    return { work: existing, created: false };
  }

  fs.mkdirSync(absolute, { recursive: true });
  const record = writeWork(
    {
      version: WORK_VERSION,
      workId,
      kind,
      root: absolute,
      workspaceRoot: path.resolve(workspaceRoot ?? root),
      mergeRequest: null,
      spec,
      title,
      createdAt: nowIso(),
      lifecycle: "active",
      owner: session ? { harness, session, pid: null, heartbeatAt: null } : null,
      sessions: session ? [`${harness}:${session}`] : [],
      repos,
      jobIds: []
    },
    env
  );
  return { work: record, created: true };
}

export function bindWork({ workId, harness = "pi", session } = {}, env = process.env) {
  if (!session) {
    throw new WorkContextError(
      "Binding needs a session id: the binding says which session owns the work, and without one it would " +
        "be the machine-wide assumption this store exists to remove."
    );
  }
  const work = loadWork(workId, env);
  ensureDirs(env);
  writeFileAtomic(bindingPath({ harness, session, env }), `${work.workId}\n${work.kind}\n${work.root}\n`);
  const label = `${harness}:${session}`;
  const updated = mutateWork(
    work.workId,
    (record) => ({
      ...record,
      sessions: record.sessions.includes(label) ? record.sessions : [...record.sessions, label]
    }),
    env
  );
  return { work: updated, binding: { harness, session, workId: work.workId, kind: work.kind, root: work.root } };
}

/** The work this session is bound to, read the way the shell fallbacks read it. */
export function readBinding({ harness = "pi", session, env = process.env } = {}) {
  if (!session) {
    return null;
  }
  const file = bindingFileFor({ harness, session, env });
  if (!file) {
    return null;
  }
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const [workId, kind, root] = raw.split("\n").map((line) => line.trim());
  if (!workId) {
    return null;
  }
  const recorded = path.basename(file).slice(0, -(String(session).length + 1));
  return { workId, kind: kind || null, root: root || null, harness: recorded || harness, session };
}

export function unbindWork({ harness = "pi", session, env = process.env } = {}) {
  if (!session) {
    return false;
  }
  // Снимается та привязка, которую действительно нашли: иначе release оставлял бы
  // файл чужого харнесса жить и сессия осталась бы привязанной после «отвязки».
  const file = bindingFileFor({ harness, session, env });
  if (!file) {
    return false;
  }
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * The active work, from the environment or the session binding — never from
 * file mtimes, never from "the nearest epic".
 *
 * Three outcomes matter to callers, and they are kept distinct:
 *  · `work` — a bound, readable record;
 *  · `problem` — a work is named but cannot be trusted (missing/corrupt record):
 *    the caller must diagnose, not guess;
 *  · neither — no binding at all, which is a legitimate state (a session that
 *    has not started any work), not an invitation to pick a neighbour.
 */
export function activeContext({ env = process.env, workspaceRoot = null, harness: harnessArg = null, session: sessionArg = null } = {}) {
  const explicit = env[WORK_ID_ENV];
  // Явно переданные харнесс и сессия важнее окружения: `--session` — это и есть
  // ответ «моя сессия такая». Игнорировать его значило печатать привязку, которую
  // сам же не читаешь: `work show` выходил «not bound» при живом файле сессии.
  const harness = harnessArg || env[HARNESS_ENV] || "pi";
  const session = sessionArg || env[OWNER_SESSION_ENV] || null;

  if (explicit) {
    const { work, corrupt, file } = readWork(explicit, env);
    if (corrupt) {
      return { work: null, source: "env", problem: `work record ${file} is unreadable`, harness, session };
    }
    if (!work) {
      return {
        work: null,
        source: "env",
        problem: `${WORK_ID_ENV}=${explicit} names no work record`,
        harness,
        session
      };
    }
    return { work, source: "env", harness, session };
  }

  const binding = readBinding({ harness, session, env });
  if (!binding) {
    return { work: null, source: "none", harness, session };
  }
  const { work, corrupt, file } = readWork(binding.workId, env);
  if (corrupt) {
    return { work: null, source: "binding", problem: `work record ${file} is unreadable`, binding, harness, session };
  }
  if (!work) {
    return {
      work: null,
      source: "binding",
      problem: `session is bound to "${binding.workId}", but its record is gone (${workFile(binding.workId, env)})`,
      binding,
      harness,
      session
    };
  }
  return { work, source: "binding", binding, harness, session };
}

/**
 * The active work or a refusal.
 *
 * Every caller that used to fall back to "the newest job in this workspace" now
 * goes through here, so the refusal names the action and the two ways out
 * instead of quietly acting on whatever it found.
 */
export function requireActive({ env = process.env, workspaceRoot = null, harness = null, session = null, action = "do this" } = {}) {
  const context = activeContext({ env, workspaceRoot, harness, session });
  if (context.work) {
    return context.work;
  }
  if (context.problem) {
    throw new WorkContextError(
      `Cannot ${action}: ${context.problem}. Nothing neighbouring was substituted — repair the work record ` +
        "or bind this session to the right one (`work bind <work-id>`).",
      { code: "broken" }
    );
  }
  throw new WorkContextError(
    `Cannot ${action} without a work context: this session is not bound to any work, and guessing from the ` +
      "workspace would be exactly the cross-work mix-up this exists to prevent. " +
      "Pass an explicit job id, or start/bind work first (`work create` / `work bind <work-id>`).",
    { code: "unbound" }
  );
}

function processAlive(pid) {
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

/**
 * Whether the recorded owner could still be working.
 *
 * A dead pid settles it. A live one does not prove the owner is *this* work's
 * owner — pids get reused — but wrongly evicting a live supervisor is far worse
 * than asking a stale one for an explicit `--force`.
 */
export function ownerIsLive(work, env = process.env) {
  const owner = work?.owner;
  if (!owner) {
    return false;
  }
  if (processAlive(owner.pid)) {
    return true;
  }
  // The pid of a `pia` command exits immediately, so liveness cannot rest on it
  // alone: an owner whose session is still bound to THIS work is still working,
  // and a takeover without `--force` is the silent eviction this guards against.
  if (owner.session) {
    try {
      const binding = readBinding({ harness: owner.harness, session: owner.session, env });
      if (binding?.workId === work.workId) {
        return true;
      }
    } catch {
      // An unreadable binding answers nothing; the heartbeat decides.
    }
  }
  const beat = Date.parse(owner.heartbeatAt ?? "");
  if (Number.isNaN(beat)) {
    return false;
  }
  return Date.now() - beat < HEARTBEAT_MARGIN_MS;
}

/**
 * Take ownership, atomically.
 *
 * `mkdir` as a mutex is what makes "exactly one supervisor" true under a race:
 * two sessions claiming at the same moment cannot both read "no owner" and both
 * write themselves in. The loser gets a conflict that names the holder.
 */
export function claimWork({ workId, harness = "pi", session, pid = process.pid, force = false } = {}, env = process.env) {
  if (!session) {
    throw new WorkContextError("Claiming a work needs the session id of the claimant.");
  }
  const outcome = { claimed: false, owner: null, conflict: null };
  mutateWork(
    workId,
    (record) => {
      const owner = record.owner;
      const sameSession = owner && owner.harness === harness && owner.session === session;
      if (owner && !sameSession && !force && ownerIsLive({ ...record, owner }, env)) {
        outcome.conflict = owner;
        return record;
      }
      outcome.claimed = true;
      outcome.owner = { harness, session, pid, heartbeatAt: nowIso(), claimedAt: nowIso() };
      return { ...record, owner: outcome.owner, lifecycle: "active" };
    },
    env
  );
  if (outcome.conflict) {
    throw new WorkContextError(
      `Work "${workId}" already has a live owner (${outcome.conflict.harness}:${outcome.conflict.session}, ` +
        `pid ${outcome.conflict.pid}). Two supervisors writing one map is the failure this guards; ` +
        "finish or release the other session, or claim with force once you know it is dead.",
      { code: "conflict" }
    );
  }
  return outcome.owner;
}

/** Keep a claim visibly alive without re-taking it. */
export function heartbeatWork({ workId, harness = "pi", session, pid = process.pid } = {}, env = process.env) {
  try {
    return mutateWork(
      workId,
      (record) => {
        if (!record.owner || record.owner.harness !== harness || record.owner.session !== session) {
          return record;
        }
        return { ...record, owner: { ...record.owner, pid, heartbeatAt: nowIso() } };
      },
      env
    );
  } catch {
    // A heartbeat on a work that vanished must not fail the run that sent it.
    return null;
  }
}

export function releaseWork({ workId, harness = "pi", session, force = false, clean = false, mr = null, jobs = [] } = {}, env = process.env) {
  const released = { value: false, conflict: null };
  try {
    mutateWork(
      workId,
      (record) => {
        const owner = record.owner;
        if (owner && !force && (owner.harness !== harness || owner.session !== session)) {
          released.conflict = owner;
          return record;
        }
        if (clean) {
          cleanupWorktrees(record, { mr, jobs });
        }
        released.value = true;
        return {
          ...record,
          owner: null,
          lifecycle: clean ? "done" : record.lifecycle === "done" ? "done" : "released",
          mergeRequest: clean ? String(mr).trim() : record.mergeRequest
        };
      },
      env
    );
  } catch (error) {
    // A lock we never got, or a live owner who refused, must not cost this
    // session its binding; a record that no longer exists must, or the session
    // stays pointed at an id nothing can resolve.
    if (error?.code === "locked" || clean) {
      throw error;
    }
    unbindWork({ harness, session, env });
    throw error;
  }
  if (released.conflict) {
    throw new WorkContextError(
      `Work "${workId}" is owned by ${released.conflict.harness}:${released.conflict.session}; ` +
        "this session cannot release someone else's claim.",
      { code: "conflict" }
    );
  }
  unbindWork({ harness, session, env });
  return released.value;
}

/**
 * Register a run against the work that started it.
 *
 * Called from the job record path, so a job that exists on disk is listed by its
 * work even if the process dies between the two writes: the record is the
 * authority for "which work", the list is a convenience index. `adoptWork`
 * repairs the index from the record, which is why losing the registration is
 * survivable rather than a lost run.
 */
export function registerJob({ workId, jobId } = {}, env = process.env) {
  if (!workId || !jobId) {
    return null;
  }
  try {
    return mutateWork(
      workId,
      (record) => ({
        ...record,
        jobIds: record.jobIds.includes(jobId) ? record.jobIds : [...record.jobIds, jobId]
      }),
      env
    );
  } catch {
    // The job record already carries its workId; a missing registration must not
    // kill the run that is otherwise fine.
    return null;
  }
}

/** Index every job whose own record names this work, repairing a lost registration. */
export function adoptWorkJobs({ workId, jobs = [] } = {}, env = process.env) {
  const known = jobs.filter((job) => job?.workId === workId).map((job) => job.id);
  if (!known.length) {
    return loadWork(workId, env);
  }
  return mutateWork(
    workId,
    (record) => {
      const merged = [...record.jobIds];
      for (const id of known) {
        if (!merged.includes(id)) {
          merged.push(id);
        }
      }
      return { ...record, jobIds: merged };
    },
    env
  );
}

export function listWorks(env = process.env) {
  const { works } = workPaths(env);
  let entries = [];
  try {
    entries = fs.readdirSync(works).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const records = [];
  for (const name of entries) {
    const { work } = readWork(name.replace(/\.json$/, ""), env);
    if (work) {
      records.push(work);
    }
  }
  return records.sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

/**
 * Which work a job belongs to, from the job's own record only.
 *
 * Deliberately not "which work's bucket is the shell in": the record travels
 * with the job, and that is the only thing that survives a `cd`.
 */
export function workOfJob(job) {
  return job?.workId ?? null;
}

export function jobBelongs(job, work) {
  return Boolean(work?.workId) && job?.workId === work.workId;
}
