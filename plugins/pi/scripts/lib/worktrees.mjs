import fs from "node:fs";
import path from "node:path";

import { runCommand } from "./process.mjs";

/**
 * Isolated trees for work that writes code.
 *
 * Two standalone tasks, or two epics, in one set of repositories used to share
 * the working tree and the index: `git add` in one session committed the other's
 * edits, a stash taken to "get out of the way" belonged to whoever popped it
 * first, and a branch switch under a running agent changed what it was editing.
 *
 * The rule this file implements is small: a work that writes gets its own tree
 * and its own branch from a recorded BASE commit, and every command that writes
 * reports which tree it is in before it writes. Nothing here ever touches the
 * shared checkout's branch, index or uncommitted files.
 */

function git(cwd, args) {
  return runCommand("git", args, { cwd });
}

function gitOut(cwd, args) {
  const result = git(cwd, args);
  return result.status === 0 ? result.stdout.trim() : "";
}

function realpathOrNull(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

export function isGitRepository(cwd) {
  return Boolean(cwd) && git(cwd, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() === "true";
}

/**
 * Everything `work create` has to know before it promises isolation.
 *
 * Read from the repository itself, not from a report or a task note: a base
 * branch guessed from a previous session's summary is how work started from a
 * commit nobody meant to build on.
 */
export function inspectRepo(repo) {
  const absolute = path.resolve(repo);
  const top = gitOut(absolute, ["rev-parse", "--show-toplevel"]);
  if (!top) {
    return { path: absolute, isRepo: false, head: null, branch: null, dirty: false, worktrees: [] };
  }
  const status = gitOut(top, ["status", "--short", "--untracked-files=all"]);
  return {
    path: top,
    isRepo: true,
    head: gitOut(top, ["rev-parse", "HEAD"]) || null,
    branch: gitOut(top, ["rev-parse", "--abbrev-ref", "HEAD"]) || null,
    dirty: Boolean(status),
    dirtyFiles: status ? status.split("\n").slice(0, 20) : [],
    worktrees: listWorktrees(top)
  };
}

export function listWorktrees(repo) {
  const raw = gitOut(repo, ["worktree", "list", "--porcelain"]);
  if (!raw) {
    return [];
  }
  const trees = [];
  let current = null;
  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), branch: null, head: null };
      trees.push(current);
      continue;
    }
    if (!current) {
      continue;
    }
    if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
  }
  return trees;
}

function branchExists(repo, branch) {
  return git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
}

function commitExists(repo, base) {
  return git(repo, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).status === 0;
}

/**
 * Check a worktree request before anything is created.
 *
 * Every check names what is wrong and what would have happened, because the
 * failure mode this replaces was a silent one: `git worktree add` over an
 * existing directory, or onto an existing branch, leaves the caller believing it
 * has an isolated tree while the work goes on in somebody else's.
 */
export function planWorktree({ repo, worktree, branch, base = "HEAD" }) {
  const inspected = inspectRepo(repo);
  if (!inspected.isRepo) {
    throw new Error(`Not a git repository: ${path.resolve(repo)}. A worktree cannot be created from it.`);
  }
  if (!branch) {
    throw new Error("A task worktree needs its own branch: without one the next `git switch` moves both works.");
  }
  if (!commitExists(inspected.path, base)) {
    throw new Error(`BASE commit "${base}" does not exist in ${inspected.path}; refusing to guess a starting point.`);
  }
  const target = path.resolve(worktree);
  const existingEntry = inspected.worktrees.find((tree) => realpathOrNull(tree.path) === realpathOrNull(target));

  if (existingEntry) {
    if (existingEntry.branch !== branch) {
      throw new Error(
        `${target} is already a worktree of ${inspected.path} on branch "${existingEntry.branch}", not "${branch}". ` +
          "Using it would put this work on another work's branch."
      );
    }
    return {
      action: "reuse",
      repo: inspected.path,
      worktree: target,
      branch,
      base: gitOut(inspected.path, ["rev-parse", `${base}^{commit}`])
    };
  }

  if (fs.existsSync(target)) {
    throw new Error(
      `${target} already exists and is not a worktree of ${inspected.path}; refusing to adopt or overwrite it.`
    );
  }
  if (branchExists(inspected.path, branch)) {
    throw new Error(
      `Branch "${branch}" already exists in ${inspected.path}; worktrees of two works must not share a branch.`
    );
  }

  return {
    action: "create",
    repo: inspected.path,
    worktree: target,
    branch,
    base: gitOut(inspected.path, ["rev-parse", `${base}^{commit}`]),
    // Recorded so the caller can prove the shared checkout was left alone.
    sourceHead: inspected.head,
    sourceBranch: inspected.branch,
    sourceDirty: inspected.dirty
  };
}

/**
 * Create the planned worktree.
 *
 * The shared checkout keeps its branch, its index and its uncommitted files:
 * `git worktree add` builds the new tree from the BASE commit, so dirt cannot
 * travel into it, and no stash is ever taken on the caller's behalf.
 */
export function createWorktree(plan) {
  if (plan.action === "reuse") {
    return { ...plan, created: false };
  }
  const added = git(plan.repo, ["worktree", "add", "-b", plan.branch, plan.worktree, plan.base]);
  if (added.status !== 0) {
    throw new Error(
      `git worktree add failed for ${plan.worktree}: ${(added.stderr || added.stdout || "").trim() || `exit ${added.status}`}`
    );
  }
  const after = inspectRepo(plan.repo);
  if (
    after.head !== plan.sourceHead ||
    after.branch !== plan.sourceBranch ||
    after.dirty !== plan.sourceDirty
  ) {
    throw new Error(
      `Creating ${plan.worktree} changed the source checkout (branch ${plan.sourceBranch}→${after.branch}, ` +
        `HEAD ${String(plan.sourceHead).slice(0, 8)}→${String(after.head).slice(0, 8)}). The worktree exists but is not trusted; ` +
        "inspect the shared checkout before continuing."
    );
  }
  return { ...plan, created: true, head: gitOut(plan.worktree, ["rev-parse", "HEAD"]) };
}

/**
 * Where a directory actually is: which worktree of which repository, on which
 * branch.
 *
 * `cwd` alone answers none of the questions the write guards need — a tool call
 * can carry `git -C`, a relative path or a symlink into another tree while the
 * session's own directory looks right.
 */
export function locate(cwd) {
  const absolute = path.resolve(cwd);
  const real = realpathOrNull(absolute) ?? absolute;
  const top = gitOut(real, ["rev-parse", "--show-toplevel"]);
  if (!top) {
    return { cwd: absolute, real, repo: null, worktree: null, branch: null, head: null };
  }
  return {
    cwd: absolute,
    real,
    repo: top,
    worktree: realpathOrNull(top) ?? top,
    branch: gitOut(top, ["rev-parse", "--abbrev-ref", "HEAD"]) || null,
    head: gitOut(top, ["rev-parse", "HEAD"]) || null
  };
}

/**
 * Does this directory belong to one of the work's recorded trees?
 *
 * Used by the gates before a write or a commit: a mismatch is reported with the
 * expected tree and the actual one, never resolved by choosing one of them.
 */
export function verifyPlacement(work, { cwd, branch = null } = {}) {
  const here = locate(cwd);
  const repos = Array.isArray(work?.repos) ? work.repos : [];
  if (!repos.length) {
    return { ok: true, reason: null, here, matched: null };
  }
  const samePath = (left, right) =>
    Boolean(left) && Boolean(right) && (realpathOrNull(left) ?? path.resolve(left)) === (realpathOrNull(right) ?? path.resolve(right));

  const matched = repos.find((entry) => samePath(entry.worktree ?? entry.repo, here.worktree ?? here.real));
  if (!matched) {
    return {
      ok: false,
      reason:
        `cwd ${here.real} is not one of the trees assigned to work ${work.workId} ` +
        `(${repos.map((entry) => entry.worktree ?? entry.repo).join(", ")}).`,
      here,
      matched: null
    };
  }
  const wanted = branch ?? matched.branch ?? null;
  if (wanted && here.branch && wanted !== here.branch) {
    return {
      ok: false,
      reason: `cwd ${here.real} is on branch "${here.branch}", but work ${work.workId} assigned "${wanted}".`,
      here,
      matched
    };
  }
  return { ok: true, reason: null, here, matched };
}

/** Default location: hidden `<workspaceRoot>/.worktrees/<workId>`, never a sibling of the project. */
export function defaultWorktreePath({ repo, workId, workspaceRoot = null }) {
  const root = workspaceRoot || process.env.WORK_CONTEXT_WORKSPACE_ROOT || process.cwd();
  return path.join(path.resolve(root), ".worktrees", String(workId));
}

function validMr(mr) {
  const value = String(mr ?? "").trim();
  if (!/^https?:\/\/\S+$/.test(value)) {
    throw new Error("--clean requires --mr <http(s) URL> for the already created merge request.");
  }
  return value;
}

function checkCleanTree(entry) {
  const repo = entry.repo ? path.resolve(entry.repo) : "";
  const tree = entry.worktree ? path.resolve(entry.worktree) : "";
  if (!repo || !tree || tree === repo || !fs.existsSync(tree)) {
    throw new Error(`Worktree is missing or is the shared checkout: ${tree || "<empty>"}.`);
  }
  const top = gitOut(tree, ["rev-parse", "--show-toplevel"]);
  if (!top || (realpathOrNull(top) ?? path.resolve(top)) !== (realpathOrNull(tree) ?? tree)) {
    throw new Error(`${tree} is not a separate git worktree; refusing to remove it.`);
  }
  const branch = gitOut(tree, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (entry.branch && branch !== entry.branch) {
    throw new Error(`${tree} is on branch ${branch}, but the work record assigns ${entry.branch}.`);
  }
  const status = git(tree, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (status.status !== 0 || status.stdout.trim()) {
    throw new Error(`${tree} has uncommitted or untracked files; commit or stash them before cleanup.`);
  }
  const upstream = gitOut(tree, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  if (upstream) {
    const ahead = gitOut(tree, ["rev-list", "--count", `${upstream}..HEAD`]);
    if (ahead !== "0") {
      throw new Error(`${tree} has ${ahead} unpushed commit(s) relative to ${upstream}.`);
    }
  } else if (!gitOut(tree, ["branch", "-r", "--contains", "HEAD"])) {
    throw new Error(`${tree} has no upstream or remote branch containing HEAD; push it and create the MR first.`);
  }
  return { repo, worktree: tree, branch };
}

/** Validate every tree before removing any of them; never delete a dirty or unpublished tree. */
export function cleanupWorktrees(work, { mr = null, jobs = [] } = {}) {
  const mergeRequest = validMr(mr);
  const active = jobs.filter((job) => job?.workId === work.workId && ["pending", "running"].includes(job.status));
  if (active.length) {
    throw new Error(`Work ${work.workId} still has active run(s): ${active.map((job) => job.id).join(", ")}.`);
  }
  const entries = (work.repos ?? []).filter((entry) => entry.isolated && entry.worktree);
  const checked = entries.map(checkCleanTree);
  for (const entry of checked) {
    const removed = git(entry.repo, ["worktree", "remove", entry.worktree]);
    if (removed.status !== 0) {
      throw new Error(`Could not remove ${entry.worktree}: ${(removed.stderr || removed.stdout).trim()}`);
    }
  }
  return checked.map((entry) => ({ ...entry, mergeRequest }));
}
