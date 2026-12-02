import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

// The work store defaults to the user's own agents home, and the journal to the
// user's data directory: both are pointed at throwaway fixtures before anything
// that writes is imported.
const FIXTURE = fs.mkdtempSync(path.join(os.tmpdir(), "pi-work-context-"));
after(() => fs.rmSync(FIXTURE, { recursive: true, force: true }));
process.env.PI_PLUGIN_DB = path.join(FIXTURE, "jobs.db");

import {
  activeContext,
  bindWork,
  claimWork,
  createWork,
  jobBelongs,
  loadWork,
  ownerIsLive,
  readBinding,
  readWork,
  registerJob,
  adoptWorkJobs,
  releaseWork,
  requireActive,
  unbindWork,
  workIdFor,
  workPaths
} from "../plugins/pi/scripts/lib/work-context.mjs";
import { belongsToWork } from "../plugins/pi/scripts/lib/fleet-events.mjs";
import { createJobRecord, jobsOfWork, resolveCancelableJob, resolveResultJob } from "../plugins/pi/scripts/lib/jobs.mjs";
import { upsertJob } from "../plugins/pi/scripts/lib/state.mjs";
import { createWorktree, defaultWorktreePath, planWorktree, verifyPlacement } from "../plugins/pi/scripts/lib/worktrees.mjs";
import { renderWorkReport } from "../plugins/pi/scripts/lib/render.mjs";

/**
 * One fixture per test: a workspace, an agents home and a job bucket, all
 * disposable, and the previous environment restored afterwards.
 *
 * The store is process-global by design (two harnesses read one directory), so a
 * test that leaked its AGENTS_HOME would write into the developer's own work
 * records.
 */
async function withFixture(run) {
  const root = fs.mkdtempSync(path.join(FIXTURE, "case-"));
  const workspaceRoot = path.join(root, "repo");
  const agentsHome = path.join(root, "agents");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const previous = {
    AGENTS_HOME: process.env.AGENTS_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA,
    PI_COMPANION_WORK_ID: process.env.PI_COMPANION_WORK_ID,
    PI_COMPANION_SESSION_ID: process.env.PI_COMPANION_SESSION_ID,
    PI_COMPANION_HARNESS: process.env.PI_COMPANION_HARNESS
  };
  process.env.AGENTS_HOME = agentsHome;
  process.env.CLAUDE_PLUGIN_DATA = path.join(root, "data");
  fs.mkdirSync(process.env.CLAUDE_PLUGIN_DATA, { recursive: true });
  delete process.env.PI_COMPANION_WORK_ID;
  try {
    return await run({ root, workspaceRoot, agentsHome });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A repository with one commit and one uncommitted file, to prove the dirt stays home. */
function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "README.md"), "base\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "base");
  fs.writeFileSync(path.join(dir, "local.txt"), "uncommitted\n");
  return dir;
}

test("a work is created once and found again by the same id", async () => {
  await withFixture(async ({ root }) => {
    const first = createWork({ kind: "work", root: path.join(root, "task"), title: "first", session: "s1" });
    const second = createWork({ kind: "work", root: path.join(root, "task"), title: "first", session: "s2" });

    assert.equal(first.created, true);
    assert.equal(second.created, false, "create is idempotent: a restart must not split the record");
    assert.equal(first.work.workId, second.work.workId);
    assert.match(first.work.workId, /^work-task-[0-9a-f]{8}$/);
    assert.deepEqual(second.work.sessions, ["pi:s1"], "a second create does not invent participation");
  });
});

test("an epic and a standalone work never share an id, even on one directory", async () => {
  await withFixture(async ({ root }) => {
    const shared = path.join(root, "same");
    const standalone = createWork({ kind: "work", root: shared });
    const epic = createWork({ kind: "epic", root: shared });
    assert.notEqual(standalone.work.workId, epic.work.workId);
    assert.equal(epic.work.kind, "epic");
  });
});

test("the binding survives a restart, because it is a file and not a process", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    bindWork({ workId: work.workId, harness: "pi", session: "session-7" });

    // A new session reads the same store: no memory of the creating process.
    const context = activeContext({ workspaceRoot, env: { ...process.env, PI_COMPANION_SESSION_ID: "session-7" } });
    assert.equal(context.work?.workId, work.workId);
    assert.equal(context.source, "binding");
    assert.equal(readBinding({ harness: "pi", session: "session-7" }).kind, "work");
  });
});

test("another session of the same harness is not bound by somebody else's binding", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    bindWork({ workId: work.workId, harness: "pi", session: "session-7" });

    const context = activeContext({ workspaceRoot, env: { ...process.env, PI_COMPANION_SESSION_ID: "session-8" } });
    assert.equal(context.work, null, "one session's binding is not the machine's work");
    assert.equal(context.source, "none");
  });
});

test("an explicit work in the environment outranks the session binding", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const bound = createWork({ kind: "work", root: path.join(root, "bound") });
    const other = createWork({ kind: "work", root: path.join(root, "other") });
    bindWork({ workId: bound.work.workId, harness: "pi", session: "session-7" });

    const context = activeContext({
      workspaceRoot,
      env: { ...process.env, PI_COMPANION_SESSION_ID: "session-7", PI_COMPANION_WORK_ID: other.work.workId }
    });
    assert.equal(context.work?.workId, other.work.workId);
    assert.equal(context.source, "env");
  });
});

test("a binding to a work whose record vanished is a diagnostic, not a prompt to guess", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    bindWork({ workId: work.workId, harness: "pi", session: "session-7" });
    fs.rmSync(workPaths().works + `/${work.workId}.json`);

    const context = activeContext({ workspaceRoot, env: { ...process.env, PI_COMPANION_SESSION_ID: "session-7" } });
    assert.equal(context.work, null);
    assert.match(context.problem, /record is gone/);
    assert.throws(() => requireActive({ workspaceRoot, env: { ...process.env, PI_COMPANION_SESSION_ID: "session-7" } }), /record is gone/);
  });
});

test("a corrupt record stops the work instead of silently becoming another one", async () => {
  await withFixture(async ({ root }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    const file = `${workPaths().works}/${work.workId}.json`;
    fs.writeFileSync(file, "{ not json");

    const read = readWork(work.workId);
    assert.equal(read.corrupt, true);
    assert.throws(() => loadWork(work.workId), /unreadable/);
  });
});

test("a live owner blocks a second claim, a dead one does not", async () => {
  await withFixture(async ({ root }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    claimWork({ workId: work.workId, harness: "pi", session: "session-7", pid: process.pid });

    assert.throws(
      () => claimWork({ workId: work.workId, harness: "pi", session: "session-8", pid: process.ppid }),
      /already has a live owner/
    );
    assert.equal(loadWork(work.workId).owner.session, "session-7", "a refused claim leaves the owner alone");

    // A supervisor that died must not lock its work forever: with its pid gone
    // and no heartbeat, the next session takes the claim over.
    const stale = loadWork(work.workId);
    stale.owner = { ...stale.owner, pid: 4_194_303, heartbeatAt: "2020-01-01T00:00:00.000Z" };
    fs.writeFileSync(`${workPaths().works}/${work.workId}.json`, JSON.stringify(stale));

    const owner = claimWork({ workId: work.workId, harness: "pi", session: "session-8", pid: 4_194_303 });
    assert.equal(owner.session, "session-8");
    assert.equal(loadWork(work.workId).owner.session, "session-8");
  });
});

test("re-claiming from the same session is not a conflict", async () => {
  await withFixture(async ({ root }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    claimWork({ workId: work.workId, harness: "pi", session: "session-7", pid: process.pid });
    const again = claimWork({ workId: work.workId, harness: "pi", session: "session-7", pid: process.pid });
    assert.equal(again.session, "session-7");
  });
});

test("a release clears the binding, and cannot be done by a stranger", async () => {
  await withFixture(async ({ root }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    claimWork({ workId: work.workId, harness: "pi", session: "session-7", pid: process.pid });
    bindWork({ workId: work.workId, harness: "pi", session: "session-7" });

    assert.throws(
      () => releaseWork({ workId: work.workId, harness: "pi", session: "session-8" }),
      /owned by pi:session-7/
    );
    assert.equal(readBinding({ harness: "pi", session: "session-7" })?.workId, work.workId);

    assert.equal(releaseWork({ workId: work.workId, harness: "pi", session: "session-7" }), true);
    assert.equal(readBinding({ harness: "pi", session: "session-7" }), null);
    assert.equal(loadWork(work.workId).owner, null);
  });
});

test("an owner that stopped beating and has no process reads as dead", async () => {
  await withFixture(async ({ root }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    assert.equal(ownerIsLive(work), false);
    claimWork({ workId: work.workId, harness: "pi", session: "session-7", pid: process.pid });
    assert.equal(ownerIsLive(loadWork(work.workId)), true);
  });
});

test("a run is stamped with its work, and a lost registration is repaired from the record", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    process.env.PI_COMPANION_SESSION_ID = "session-7";
    bindWork({ workId: work.workId, harness: "pi", session: "session-7" });

    const record = createJobRecord({ id: "pi-work-1", kind: "delegate", workspaceRoot });
    assert.equal(record.workId, work.workId);
    assert.equal(record.workOwner, "pi:session-7");
    assert.equal(record.claudeSessionId, "session-7");
    upsertJob(workspaceRoot, record);
    assert.deepEqual(loadWork(work.workId).jobIds, ["pi-work-1"]);

    // The registration is an index: a run whose id was lost from it is found by
    // its own record, which is why the repair does not need a manual.
    const file = `${workPaths().works}/${work.workId}.json`;
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    stored.jobIds = [];
    fs.writeFileSync(file, JSON.stringify(stored));
    adoptWorkJobs({ workId: work.workId, jobs: [{ id: "pi-work-1", workId: work.workId }] });
    assert.deepEqual(loadWork(work.workId).jobIds, ["pi-work-1"]);
    assert.equal(registerJob({ workId: "work-missing-00000000", jobId: "x" }), null, "a missing work never kills the run");
  });
});

test("a run started with no work bound says so instead of being adopted later", async () => {
  await withFixture(async ({ workspaceRoot }) => {
    delete process.env.PI_COMPANION_SESSION_ID;
    const record = createJobRecord({ id: "pi-orphan-1", kind: "delegate", workspaceRoot });
    assert.equal(record.workId, undefined);
    assert.equal(record.workOwner, undefined);
  });
});

test("two works in one workspace do not answer each other's result", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const mine = createWork({ kind: "work", root: path.join(root, "mine") });
    const neighbour = createWork({ kind: "work", root: path.join(root, "neighbour") });

    process.env.PI_COMPANION_SESSION_ID = "session-7";
    bindWork({ workId: neighbour.work.workId, harness: "pi", session: "session-7" });
    const theirs = createJobRecord({ id: "pi-theirs", kind: "delegate", workspaceRoot, summary: "their answer" });
    upsertJob(workspaceRoot, { ...theirs, status: "completed", completedAt: new Date().toISOString() });

    // Bound to `mine`, the finished run of `neighbour` is not an answer: the
    // refusal names the missing runs instead of returning the neighbour's text.
    bindWork({ workId: mine.work.workId, harness: "pi", session: "session-7" });
    assert.throws(() => resolveResultJob(workspaceRoot), /has no registered runs/);

    const jobs = jobsOfWork(workspaceRoot, loadWork(mine.work.workId));
    assert.deepEqual(jobs, []);
    assert.equal(jobBelongs(loadWork(neighbour.work.workId), { workId: theirs.workId }), true);
  });
});

test("the work's own finished run is the answer, and an unfinished one is refused by name", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    process.env.PI_COMPANION_SESSION_ID = "session-7";
    bindWork({ workId: work.workId, harness: "pi", session: "session-7" });

    const running = createJobRecord({ id: "pi-live", kind: "delegate", workspaceRoot });
    upsertJob(workspaceRoot, { ...running, status: "running", pid: process.pid });
    assert.throws(() => resolveResultJob(workspaceRoot), /No finished run of work/);

    const done = createJobRecord({ id: "pi-done", kind: "delegate", workspaceRoot, summary: "mine" });
    upsertJob(workspaceRoot, { ...done, status: "completed", completedAt: new Date().toISOString() });
    const resolved = resolveResultJob(workspaceRoot);
    assert.equal(resolved.job.id, "pi-done");
  });
});

test("two live runs of one work still need an id before one of them is cancelled", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task") });
    process.env.PI_COMPANION_SESSION_ID = "session-7";
    bindWork({ workId: work.workId, harness: "pi", session: "session-7" });

    for (const id of ["pi-a", "pi-b"]) {
      upsertJob(workspaceRoot, {
        ...createJobRecord({ id, kind: "delegate", workspaceRoot }),
        status: "running",
        pid: process.pid
      });
    }
    // Both belong to this work, so the choice between them is the user's: a
    // convenience "newest one" would cancel the wrong run.
    assert.throws(() => resolveCancelableJob(workspaceRoot), /Multiple runs of work/);
    assert.equal(resolveCancelableJob(workspaceRoot, "pi-a").id, "pi-a");
  });
});

test("an announcement belongs to one work, and a duplicate is not a second ending", () => {
  const event = { id: "pi-1", status: "completed", workId: "work-a-00000000", workOwner: "pi:s1" };
  assert.equal(belongsToWork(event, { workId: "work-a-00000000" }), true);
  assert.equal(belongsToWork(event, { workId: "work-b-11111111" }), false);
  assert.equal(belongsToWork(event, { owner: "pi:s1" }), true);
  assert.equal(belongsToWork(event, { owner: "pi:s2" }), false);
  assert.equal(belongsToWork({ id: "pi-2", workId: null }, { workId: "work-a-00000000" }), false);
});

test("the report says which work, from where, and owned by whom", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const { work } = createWork({ kind: "work", root: path.join(root, "task"), title: "isolated" });
    process.env.PI_COMPANION_SESSION_ID = "session-7";
    bindWork({ workId: work.workId, harness: "pi", session: "session-7" });
    claimWork({ workId: work.workId, harness: "pi", session: "session-7", pid: process.pid });

    const active = activeContext({ workspaceRoot, env: process.env });
    const report = renderWorkReport({
      context: { ...active, ownerLive: ownerIsLive(active.work) },
      binding: readBinding({ harness: "pi", session: "session-7" }),
      jobs: [],
      paths: workPaths()
    });
    assert.match(report, new RegExp(work.workId));
    assert.match(report, /Source: session binding/);
    assert.match(report, /Owner: pi:session-7 \(pid \d+, live\)/);
    assert.match(report, /No runs registered/);
  });
});

test("default task trees use the hidden workspace directory", async () => {
  await withFixture(async ({ root, workspaceRoot }) => {
    const repo = initRepo(path.join(root, "repo"));
    const workId = "work-hidden-abcdef01";
    const target = defaultWorktreePath({ repo, workId, workspaceRoot });
    assert.equal(target, path.join(workspaceRoot, ".worktrees", workId));
    assert.notEqual(target, path.join(root, "worktrees", workId));

    const created = createWork({ kind: "work", root: path.join(root, "task"), workspaceRoot });
    assert.equal(created.work.workspaceRoot, workspaceRoot);
    assert.equal(created.work.mergeRequest, null);
  });
});

test("clean release removes only a clean pushed tree after an MR", async () => {
  await withFixture(async ({ root, agentsHome }) => {
    const cli = path.join(process.cwd(), "plugins", "pi", "scripts", "pi-companion.mjs");
    const workspace = path.join(root, "workspace");
    const repo = initRepo(path.join(root, "repo"));
    fs.mkdirSync(workspace, { recursive: true });
    const env = { ...process.env, AGENTS_HOME: agentsHome, PI_COMPANION_SESSION_ID: "cleanup-1" };
    const created = JSON.parse(execFileSync(
      process.execPath,
      [cli, "work", "create", "--kind", "work", "--title", "cleanup", "--root", path.join(root, "task"), "--repo", repo, "--isolate", "--json"],
      { cwd: workspace, env, encoding: "utf8" }
    ));
    const work = created.work;
    const tree = work.repos[0].worktree;
    assert.equal(tree, path.join(fs.realpathSync(workspace), ".worktrees", work.workId));
    assert.equal(fs.existsSync(tree), true);

    const releaseWithoutMr = () => spawnSync(
      process.execPath,
      [cli, "work", "release", work.workId, "--clean", "--json"],
      { cwd: workspace, env, encoding: "utf8" }
    );
    let result = releaseWithoutMr();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /merge request/i);
    assert.equal(fs.existsSync(tree), true);

    const release = () => spawnSync(
      process.execPath,
      [cli, "work", "release", work.workId, "--clean", "--mr", "https://example.test/mr/7", "--json"],
      { cwd: workspace, env, encoding: "utf8" }
    );
    fs.writeFileSync(path.join(tree, "dirty.txt"), "keep me\n");
    result = release();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /uncommitted|untracked/);
    assert.equal(fs.existsSync(tree), true);
    fs.rmSync(path.join(tree, "dirty.txt"));

    result = release();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /upstream|remote branch/);
    assert.equal(fs.existsSync(tree), true);

    const remote = path.join(root, "remote.git");
    fs.mkdirSync(remote, { recursive: true });
    git(remote, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", remote);
    git(tree, "push", "-q", "-u", "origin", work.repos[0].branch);
    upsertJob(workspace, { id: "pi-active-cleanup", workId: work.workId, status: "running", pid: process.pid });
    result = release();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /active run/);
    assert.equal(fs.existsSync(tree), true);
    upsertJob(workspace, { id: "pi-active-cleanup", workId: work.workId, status: "completed" });

    result = release();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(tree), false);
    assert.equal(loadWork(work.workId).lifecycle, "done");
    assert.equal(loadWork(work.workId).mergeRequest, "https://example.test/mr/7");
    assert.equal(readBinding({ harness: "pi", session: "cleanup-1" }), null);
  });
});

test("a task tree is built from the recorded base and the shared checkout keeps its dirt", async () => {
  await withFixture(async ({ root }) => {
    const repo = initRepo(path.join(root, "repo"));
    const base = git(repo, "rev-parse", "HEAD");
    const worktree = path.join(root, "worktrees", "task");

    const plan = planWorktree({ repo, worktree, branch: "work/task" });
    assert.equal(plan.action, "create");
    assert.equal(plan.base, base);
    assert.equal(plan.sourceDirty, true, "the fixture's checkout is dirty on purpose");

    const created = createWorktree(plan);
    assert.equal(created.created, true);
    assert.equal(git(worktree, "rev-parse", "HEAD"), base);
    assert.equal(git(worktree, "rev-parse", "--abbrev-ref", "HEAD"), "work/task");

    // The shared checkout is untouched: same branch, same HEAD, and the
    // uncommitted file did not travel into the task tree.
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(git(repo, "rev-parse", "HEAD"), base);
    assert.equal(fs.existsSync(path.join(repo, "local.txt")), true);
    assert.equal(fs.existsSync(path.join(worktree, "local.txt")), false);
    assert.equal(git(repo, "status", "--short").includes("local.txt"), true);
  });
});

test("a branch that already exists is refused, not reused", async () => {
  await withFixture(async ({ root }) => {
    const repo = initRepo(path.join(root, "repo"));
    git(repo, "branch", "work/taken");
    assert.throws(
      () => planWorktree({ repo, worktree: path.join(root, "tree"), branch: "work/taken" }),
      /already exists/
    );
  });
});

test("an occupied directory is refused, not adopted", async () => {
  await withFixture(async ({ root }) => {
    const repo = initRepo(path.join(root, "repo"));
    const occupied = path.join(root, "occupied");
    fs.mkdirSync(occupied);
    assert.throws(() => planWorktree({ repo, worktree: occupied, branch: "work/x" }), /already exists/);
  });
});

test("a write outside the work's own trees is refused with both paths", async () => {
  await withFixture(async ({ root }) => {
    const repo = initRepo(path.join(root, "repo"));
    const worktree = path.join(root, "worktrees", "task");
    const plan = planWorktree({ repo, worktree, branch: "work/task" });
    createWorktree(plan);

    const work = { workId: "work-task-abcdef01", repos: [{ repo, worktree, branch: "work/task" }] };
    const inside = verifyPlacement(work, { cwd: worktree });
    assert.equal(inside.ok, true);

    const outside = verifyPlacement(work, { cwd: repo });
    assert.equal(outside.ok, false);
    assert.match(outside.reason, /is not one of the trees assigned to work/);
  });
});

test("a tree on the wrong branch is refused", async () => {
  await withFixture(async ({ root }) => {
    const repo = initRepo(path.join(root, "repo"));
    const worktree = path.join(root, "worktrees", "task");
    createWorktree(planWorktree({ repo, worktree, branch: "work/task" }));
    git(worktree, "switch", "-q", "-c", "detour");

    const work = { workId: "work-task-abcdef01", repos: [{ repo, worktree, branch: "work/task" }] };
    const verdict = verifyPlacement(work, { cwd: worktree });
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /on branch "detour"/);
  });
});

test("a work without recorded trees does not refuse every directory", () => {
  const verdict = verifyPlacement({ workId: "work-readonly-00000000", repos: [] }, { cwd: FIXTURE });
  assert.equal(verdict.ok, true, "a read-only discussion has no tree to be in");
});

test("the CLI answers `work show` instead of throwing, and `work list` counts runs", async () => {
  await withFixture(async ({ root, agentsHome }) => {
    const cli = path.join(process.cwd(), "plugins", "pi", "scripts", "pi-companion.mjs");
    const env = { ...process.env, AGENTS_HOME: agentsHome, PI_COMPANION_SESSION_ID: "cli-1" };
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    const created = execFileSync(process.execPath, [cli, "work", "create", "--kind", "work", "--title", "cli", "--json"], {
      cwd: workspace,
      env,
      encoding: "utf8"
    });
    const work = JSON.parse(created).work;

    const shown = execFileSync(process.execPath, [cli, "work", "show"], { cwd: workspace, env, encoding: "utf8" });
    assert.match(shown, new RegExp(work.workId));
    assert.match(shown, /Kind: work/);

    registerJob({ workId: work.workId, jobId: "pi-cli-1" }, env);
    upsertJob(workspace, { id: "pi-cli-1", status: "completed", workspaceRoot: workspace });
    const listed = execFileSync(process.execPath, [cli, "work", "list"], { cwd: workspace, env, encoding: "utf8" });
    assert.match(listed, /1 run\(s\)/);
  });
});

test("`work check --cwd` checks the directory it was given, not the workspace", async () => {
  await withFixture(async ({ root, agentsHome }) => {
    const cli = path.join(process.cwd(), "plugins", "pi", "scripts", "pi-companion.mjs");
    const env = { ...process.env, AGENTS_HOME: agentsHome, PI_COMPANION_SESSION_ID: "cli-2" };
    const workspace = path.join(root, "ws");
    const repo = initRepo(path.join(root, "repo"));
    fs.mkdirSync(workspace, { recursive: true });

    const created = JSON.parse(
      execFileSync(
        process.execPath,
        [cli, "work", "create", "--kind", "work", "--title", "t", "--repo", repo, "--isolate", "--json"],
        { cwd: workspace, env, encoding: "utf8" }
      )
    );
    const worktree = created.work.repos[0].worktree;
    const own = execFileSync(
      process.execPath,
      [cli, "work", "check", "--cwd", worktree],
      { cwd: workspace, env, encoding: "utf8" }
    );
    assert.match(own, /^OK · /);
    const foreign = execFileSync(
      process.execPath,
      [cli, "work", "check", "--cwd", repo],
      { cwd: workspace, env, encoding: "utf8" }
    );
    assert.match(foreign, /^REFUSED · /);
  });
});

test("a second `create` in one checkout refuses to merge two tasks into one work", async () => {
  await withFixture(async ({ root, agentsHome }) => {
    const cli = path.join(process.cwd(), "plugins", "pi", "scripts", "pi-companion.mjs");
    const env = { ...process.env, AGENTS_HOME: agentsHome, PI_COMPANION_SESSION_ID: "cli-3" };
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });
    execFileSync(process.execPath, [cli, "work", "create", "--kind", "work", "--json"], { cwd: workspace, env, encoding: "utf8" });
    assert.throws(
      () => execFileSync(process.execPath, [cli, "work", "create", "--kind", "work", "--json"], { cwd: workspace, env, encoding: "utf8", stdio: "pipe" }),
      /needs? their own --title|A work already lives at/
    );
  });
});
