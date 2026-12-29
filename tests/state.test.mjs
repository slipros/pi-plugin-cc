import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("parallel writers keep every job, and never delete each other's results", async () => {
  const { spawn } = await import("node:child_process");
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-state-race-"));
  const jobsDir = path.dirname(state.resolveJobFile(root, "probe"));

  // Existing history: the thing a concurrent writer used to wipe out.
  for (let index = 0; index < 12; index += 1) {
    const id = `old-${index}`;
    state.writeJobFile(root, id, { id, status: "completed", title: id });
    state.upsertJob(root, { id, status: "completed" });
  }

  // Four processes updating their own job as fast as a progress reporter would.
  const writer = `
    import { upsertJob, writeJobFile } from "${path.resolve("plugins/pi/scripts/lib/state.mjs")}";
    const [root, id] = [process.argv[1], process.argv[2]];
    writeJobFile(root, id, { id, status: "running", title: id });
    for (let i = 0; i < 60; i += 1) upsertJob(root, { id, phase: "step-" + i, status: "running" });
  `;
  const children = ["a", "b", "c", "d"].map((name) =>
    spawn(process.execPath, ["--input-type=module", "-e", writer, root, `new-${name}`], { stdio: "ignore" })
  );
  await Promise.all(children.map((child) => new Promise((resolve) => child.on("close", resolve))));

  try {
    const jobs = state.listJobs(root);
    assert.equal(jobs.filter((job) => job.id.startsWith("old-")).length, 12, "history survives concurrent writers");
    for (const name of ["a", "b", "c", "d"]) {
      assert.ok(jobs.some((job) => job.id === `new-${name}`), `writer ${name} is not lost`);
    }
    assert.equal(fs.readdirSync(jobsDir).filter((file) => file.endsWith(".json")).length, 16);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.dirname(jobsDir), { recursive: true, force: true });
  }
});

async function withTempState(run) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-state-unit-"));
  const root = path.join(dataDir, "repo");
  fs.mkdirSync(root);
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  try {
    return await run(root, dataDir);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = previous;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test("withStateLock writes PID+nonce, rejects live stale lock with StateLockTimeoutError, and never calls fn(false)", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");
  await withTempState((root) => {
    state.ensureStateDir(root);
    const lockPath = `${state.resolveStateFile(root)}.lock`;
    const ownerPath = path.join(lockPath, "owner.json");

    // 1. Normal hold creates owner.json with pid + cryptographic nonce and removes it on exit.
    let seenOwner = null;
    const ret = state.withStateLock(root, (held) => {
      assert.equal(held, true);
      seenOwner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
      return 42;
    });
    assert.equal(ret, 42);
    assert.equal(seenOwner.pid, process.pid);
    assert.match(seenOwner.nonce, /^[0-9a-f]{32}$/);
    assert.equal(fs.existsSync(lockPath), false);

    // 2. Stale mtime with a LIVE PID must NOT be stolen, throws StateLockTimeoutError, and NEVER calls fn.
    fs.mkdirSync(lockPath);
    const foreignOwner = { pid: process.pid, nonce: "live-foreign-nonce", acquiredAt: new Date().toISOString() };
    fs.writeFileSync(ownerPath, JSON.stringify(foreignOwner));
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    let called = false;
    assert.throws(
      () =>
        state.withStateLock(
          root,
          () => {
            called = true;
          },
          { timeoutMs: 80, pollMs: 10, staleMs: 50 }
        ),
      (err) => err instanceof state.StateLockTimeoutError && err.code === "STATE_LOCK_TIMEOUT"
    );
    assert.equal(called, false, "fn must never be invoked when lock acquisition fails");
    assert.deepEqual(JSON.parse(fs.readFileSync(ownerPath, "utf8")), foreignOwner, "live owner lock stays intact");

    // 3. Stale mtime with a DEAD PID IS reclaimed cleanly.
    fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-nonce" }));
    fs.utimesSync(lockPath, oldTime, oldTime);
    let reclaimedHeld = false;
    state.withStateLock(
      root,
      (held) => {
        reclaimedHeld = held;
        const nextOwner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
        assert.equal(nextOwner.pid, process.pid);
        assert.notEqual(nextOwner.nonce, "dead-nonce");
      },
      { timeoutMs: 200, pollMs: 10, staleMs: 50 }
    );
    assert.equal(reclaimedHeld, true);
    assert.equal(fs.existsSync(lockPath), false);
  });
});

test("withStateLock never removes a lock whose nonce changed, even with matching PID", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");
  await withTempState((root) => {
    const lockPath = `${state.resolveStateFile(root)}.lock`;
    const ownerPath = path.join(lockPath, "owner.json");
    const foreign = { pid: process.pid, nonce: "swapped-foreign-nonce" };

    state.withStateLock(root, () => {
      fs.writeFileSync(ownerPath, JSON.stringify(foreign));
    });
    assert.equal(fs.existsSync(lockPath), true, "foreign lock with different nonce must survive finally");
    assert.deepEqual(JSON.parse(fs.readFileSync(ownerPath, "utf8")), foreign);
  });
});

test("corrupt state.json fails closed without overwriting state or deleting job files/logs", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");
  await withTempState((root) => {
    state.ensureStateDir(root);
    const stateFile = state.resolveStateFile(root);
    const jobFile = state.writeJobFile(root, "keep-1", { id: "keep-1", status: "completed", rendered: "precious" });
    const logFile = state.resolveJobLogFile(root, "keep-1");
    fs.writeFileSync(logFile, "keep log\n", "utf8");

    for (const badContent of ["{broken json", "[]", JSON.stringify({ version: 1 })]) {
      fs.writeFileSync(stateFile, badContent, "utf8");
      assert.equal(state.loadState(root).readable, false);
      assert.throws(() => state.updateState(root, (s) => s.jobs.push({ id: "x" })), /corrupted|unreadable/i);
      assert.throws(() => state.upsertJob(root, { id: "x", status: "running" }), /corrupted|unreadable/i);
      assert.throws(() => state.updateJobRecord(root, "keep-1", { phase: "working" }), /corrupted|unreadable/i);
      assert.throws(() => state.saveState(root, { version: 1, jobs: [] }), /corrupted|unreadable/i);

      assert.equal(fs.readFileSync(stateFile, "utf8"), badContent, "corrupt state.json bytes must stay untouched");
      assert.equal(fs.existsSync(jobFile), true, "job file must not be deleted");
      assert.equal(fs.existsSync(logFile), true, "log file must not be deleted");
    }
  });
});

test("writeFileAtomic fsyncs before rename and cleans up .tmp on write/fsync/rename errors", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");
  await withTempState((root) => {
    const dir = state.resolveStateDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, "atomic.json");
    fs.writeFileSync(target, '{"ok":"old"}\n', "utf8");

    const order = [];
    const spyFs = {
      openSync: (...args) => {
        order.push("open");
        return fs.openSync(...args);
      },
      writeSync: (...args) => {
        order.push("write");
        return fs.writeSync(...args);
      },
      fsyncSync: (...args) => {
        order.push("fsync");
        return fs.fsyncSync(...args);
      },
      closeSync: (...args) => {
        order.push("close");
        return fs.closeSync(...args);
      },
      renameSync: (...args) => {
        order.push("rename");
        return fs.renameSync(...args);
      }
    };
    state.writeFileAtomic(target, '{"ok":"new"}\n', { fsImpl: spyFs });
    assert.deepEqual(order, ["open", "write", "fsync", "close", "rename"]);
    assert.equal(fs.readFileSync(target, "utf8"), '{"ok":"new"}\n');
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);

    for (const failStep of ["writeSync", "fsyncSync", "renameSync"]) {
      const failingFs = {
        ...fs,
        [failStep]: () => {
          throw new Error(`injected ${failStep} error`);
        }
      };
      assert.throws(() => state.writeFileAtomic(target, '{"ok":"bad"}\n', { fsImpl: failingFs }), new RegExp(failStep));
      assert.equal(fs.readFileSync(target, "utf8"), '{"ok":"new"}\n', `${failStep} failure must preserve original`);
      assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0, `${failStep} must remove .tmp`);
    }
  });
});

test("updateJobRecord updates state.json + jobFile atomically and protects terminal statuses from rollback", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");
  await withTempState((root) => {
    const completedAt = "2026-12-29T00:00:00.000Z";
    state.updateJobRecord(
      root,
      "job-term",
      { id: "job-term", status: "completed", phase: "done", pid: null, completedAt, rendered: "final report" },
      { createJobFile: true, statePatch: { id: "job-term", status: "completed", phase: "done", pid: null, completedAt } }
    );
    assert.equal("rendered" in state.listJobs(root)[0], false, "state.json stays compact");
    assert.equal(state.readJobFile(state.resolveJobFile(root, "job-term")).rendered, "final report");

    // Delayed progress and erroneous terminal overrides must not roll back completed.
    for (const latePatch of [
      { id: "job-term", phase: "working", usage: { input: 5 } },
      { id: "job-term", status: "running", phase: "starting", completedAt: null, pid: 1234 },
      { id: "job-term", status: "cancelled", phase: "cancelled", completedAt: "2026-12-29T01:00:00.000Z" },
      { id: "job-term", status: "failed", phase: "failed", completedAt: "2026-12-29T01:00:00.000Z" }
    ]) {
      state.updateJobRecord(root, "job-term", latePatch);
      const stateRow = state.listJobs(root).find((j) => j.id === "job-term");
      const fileRow = state.readJobFile(state.resolveJobFile(root, "job-term"));
      assert.equal(stateRow.status, "completed");
      assert.equal(stateRow.phase, "done");
      assert.equal(stateRow.completedAt, completedAt);
      assert.equal(stateRow.pid, null);
      assert.equal(fileRow.status, "completed");
      assert.equal(fileRow.phase, "done");
      assert.equal(fileRow.completedAt, completedAt);
      assert.equal(fileRow.pid, null);
    }

    // Terminal failed also resists rollback to running.
    state.updateJobRecord(root, "job-fail", { id: "job-fail", status: "failed", phase: "failed", completedAt }, { createJobFile: true });
    state.updateJobRecord(root, "job-fail", { id: "job-fail", status: "running", phase: "working" });
    assert.equal(state.listJobs(root).find((j) => j.id === "job-fail").status, "failed");
    assert.equal(state.readJobFile(state.resolveJobFile(root, "job-fail")).status, "failed");
  });
});

test("PROP-06(a): concurrent updateJobRecord writers produce valid JSON, zero lost updates, zero .tmp, and no completed rollback", async () => {
  const { spawn } = await import("node:child_process");
  const state = await import("../plugins/pi/scripts/lib/state.mjs");
  await withTempState(async (root, dataDir) => {
    const jobsDir = path.dirname(state.resolveJobFile(root, "probe"));
    const script = `
      import { updateJobRecord } from "${path.resolve("plugins/pi/scripts/lib/state.mjs")}";
      const [root, id] = [process.argv[1], process.argv[2]];
      updateJobRecord(root, id, { id, status: "running", phase: "starting" }, { createJobFile: true });
      for (let i = 0; i < 20; i += 1) {
        updateJobRecord(root, id, { id, phase: "step-" + i, seq: i });
      }
      updateJobRecord(root, id, { id, status: "completed", phase: "done", pid: null, completedAt: "2026-12-29T00:00:00.000Z" });
      updateJobRecord(root, id, { id, status: "running", phase: "late-progress" });
    `;
    const names = ["w1", "w2", "w3", "w4", "w5", "w6"];
    const children = names.map((name) =>
      spawn(process.execPath, ["--input-type=module", "-e", script, root, name], {
        env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
        stdio: ["ignore", "ignore", "pipe"]
      })
    );
    const stderrs = children.map(() => "");
    children.forEach((child, idx) => {
      child.stderr.on("data", (chunk) => {
        stderrs[idx] += String(chunk);
      });
    });
    const codes = await Promise.all(
      children.map((child) => new Promise((resolve) => child.on("close", resolve)))
    );
    assert.deepEqual(codes, names.map(() => 0), stderrs.filter(Boolean).join("\n"));

    const loaded = state.loadState(root);
    assert.equal(loaded.readable, true);
    assert.equal(loaded.jobs.length, names.length);
    for (const name of names) {
      const s = loaded.jobs.find((j) => j.id === name);
      const f = state.readJobFile(state.resolveJobFile(root, name));
      assert.equal(s.status, "completed");
      assert.equal(s.phase, "done");
      assert.equal(f.status, "completed");
      assert.equal(f.phase, "done");
    }
    assert.equal(fs.readdirSync(jobsDir).filter((file) => file.endsWith(".tmp")).length, 0);
    assert.equal(fs.readdirSync(state.resolveStateDir(root)).filter((file) => file.endsWith(".tmp")).length, 0);
  });
});

test("withStateLock releases own lock on exception, retries when lock clears before timeout, and refuses lockless writes on timeout", async () => {
  const { spawn } = await import("node:child_process");
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  await withTempState(async (root, dataDir) => {
    state.ensureStateDir(root);
    const lockPath = `${state.resolveStateFile(root)}.lock`;

    // 1. Exception inside critical section frees lock for subsequent callers.
    assert.throws(
      () =>
        state.withStateLock(root, () => {
          throw new Error("critical boom");
        }),
      /critical boom/
    );
    assert.equal(fs.existsSync(lockPath), false, "lock directory removed after exception");
    assert.equal(
      state.withStateLock(root, (held) => (held ? "recovered" : "bad")),
      "recovered"
    );

    // 2. Retry acquisition succeeds once after a brief lock release within timeout.
    const holderScript = `
      import { withStateLock } from "${path.resolve("plugins/pi/scripts/lib/state.mjs")}";
      const [root] = [process.argv[1]];
      withStateLock(root, () => {
        process.stdout.write("HELD\\n");
        const until = Date.now() + 80;
        while (Date.now() < until) {}
      });
    `;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript, root], {
      env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
      stdio: ["ignore", "pipe", "pipe"]
    });
    await new Promise((resolve, reject) => {
      let err = "";
      holder.stderr.on("data", (c) => (err += String(c)));
      holder.stdout.on("data", (c) => {
        if (String(c).includes("HELD")) resolve();
      });
      holder.on("close", (code) => reject(new Error(`holder exited (${code}) before HELD: ${err}`)));
    });
    let fnCalls = 0;
    const retryResult = state.withStateLock(
      root,
      (held) => {
        fnCalls += 1;
        assert.equal(held, true);
        return "acquired-after-retry";
      },
      { timeoutMs: 2000, pollMs: 15 }
    );
    assert.equal(retryResult, "acquired-after-retry");
    assert.equal(fnCalls, 1);
    assert.equal(fs.existsSync(lockPath), false);
    await new Promise((resolve) => holder.on("close", resolve));

    // 3. Timeout on live lock leaves BOTH state.json and jobFile byte-for-byte identical.
    state.updateJobRecord(root, "job-locked", { id: "job-locked", status: "running", phase: "init" }, { createJobFile: true });
    const stateFile = state.resolveStateFile(root);
    const jobFile = state.resolveJobFile(root, "job-locked");
    const beforeState = fs.readFileSync(stateFile, "utf8");
    const beforeJob = fs.readFileSync(jobFile, "utf8");

    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, nonce: "live-blocker" }));
    try {
      assert.throws(
        () => state.updateJobRecord(root, "job-locked", { phase: "should-not-write" }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.throws(
        () => state.upsertJob(root, { id: "job-locked", phase: "should-not-write" }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.throws(
        () => state.updateState(root, (s) => s.jobs.push({ id: "x" })),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(fs.readFileSync(stateFile, "utf8"), beforeState);
      assert.equal(fs.readFileSync(jobFile, "utf8"), beforeJob);
    } finally {
      fs.unlinkSync(path.join(lockPath, "owner.json"));
      fs.rmdirSync(lockPath);
    }
  });
});

test("stale lock race among concurrent reclaimers never steals winner's lock or corrupts owner", async () => {
  const { spawn } = await import("node:child_process");
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  await withTempState(async (root, dataDir) => {
    state.ensureStateDir(root);
    const lockPath = `${state.resolveStateFile(root)}.lock`;
    const ownerPath = path.join(lockPath, "owner.json");

    for (let round = 0; round < 5; round += 1) {
      fs.mkdirSync(lockPath, { recursive: true });
      fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: `dead-${round}` }));
      const oldTime = new Date(Date.now() - 60_000);
      fs.utimesSync(lockPath, oldTime, oldTime);

      const racerScript = `
        import { updateJobRecord } from "${path.resolve("plugins/pi/scripts/lib/state.mjs")}";
        const [root, id, round] = [process.argv[1], process.argv[2], process.argv[3]];
        updateJobRecord(root, id, { id, status: "running", phase: "r-" + round }, { createJobFile: true });
      `;
      const racers = ["r1", "r2", "r3"].map((id) =>
        spawn(process.execPath, ["--input-type=module", "-e", racerScript, root, `${id}-${round}`, String(round)], {
          env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
          stdio: ["ignore", "ignore", "pipe"]
        })
      );
      const codes = await Promise.all(racers.map((c) => new Promise((r) => c.on("close", r))));
      assert.deepEqual(codes, [0, 0, 0]);
      assert.equal(fs.existsSync(lockPath), false, `round ${round}: lock cleaned up`);
      for (const id of ["r1", "r2", "r3"]) {
        assert.ok(state.listJobs(root).some((j) => j.id === `${id}-${round}`));
      }
    }
  });
});

test("updateJobRecord supports mutator functions and protects cancelled as well as completed from rollback", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");
  await withTempState((root) => {
    const completedAt = "2026-12-29T00:00:00.000Z";
    state.updateJobRecord(
      root,
      "job-mut",
      { id: "job-mut", status: "completed", phase: "done", completedAt, pid: null },
      { createJobFile: true }
    );
    state.updateJobRecord(root, "job-mut", (rec) => ({ ...rec, status: "running", phase: "late-fn", pid: 999 }));
    assert.equal(state.listJobs(root).find((j) => j.id === "job-mut").status, "completed");
    assert.equal(state.readJobFile(state.resolveJobFile(root, "job-mut")).status, "completed");

    state.updateJobRecord(
      root,
      "job-can",
      { id: "job-can", status: "cancelled", phase: "cancelled", completedAt, pid: null },
      { createJobFile: true }
    );
    state.updateJobRecord(root, "job-can", { id: "job-can", status: "running", phase: "working" });
    assert.equal(state.listJobs(root).find((j) => j.id === "job-can").status, "cancelled");
    assert.equal(state.readJobFile(state.resolveJobFile(root, "job-can")).status, "cancelled");
  });
});

test("concurrent progress updates + terminal completion on the SAME job produce valid JSON and preserve completed", async () => {
  const { spawn } = await import("node:child_process");
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  await withTempState(async (root, dataDir) => {
    const jobId = "same-job-race";
    state.updateJobRecord(root, jobId, { id: jobId, status: "running", phase: "starting" }, { createJobFile: true });
    const stateFile = state.resolveStateFile(root);
    const jobFile = state.resolveJobFile(root, jobId);

    const progressScript = `
      import { updateJobRecord } from "${path.resolve("plugins/pi/scripts/lib/state.mjs")}";
      const [root, id] = [process.argv[1], process.argv[2]];
      for (let i = 0; i < 40; i += 1) {
        updateJobRecord(root, id, { id, status: "running", phase: "step-" + i, seq: i });
      }
    `;
    const terminalScript = `
      import { updateJobRecord } from "${path.resolve("plugins/pi/scripts/lib/state.mjs")}";
      const [root, id] = [process.argv[1], process.argv[2]];
      await new Promise((r) => setTimeout(r, 25));
      updateJobRecord(root, id, { id, status: "completed", phase: "done", pid: null, completedAt: "2026-12-29T00:05:00.000Z", summary: "final-ok" });
    `;

    const pChild = spawn(process.execPath, ["--input-type=module", "-e", progressScript, root, jobId], {
      env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
      stdio: ["ignore", "ignore", "pipe"]
    });
    const tChild = spawn(process.execPath, ["--input-type=module", "-e", terminalScript, root, jobId], {
      env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
      stdio: ["ignore", "ignore", "pipe"]
    });

    // Continuously read state.json and jobFile during concurrent writes: every read must be valid JSON.
    let reads = 0;
    let bothDone = false;
    const pDone = new Promise((r) => pChild.on("close", r));
    const tDone = new Promise((r) => tChild.on("close", r));
    Promise.all([pDone, tDone]).then(() => {
      bothDone = true;
    });
    while (!bothDone) {
      JSON.parse(fs.readFileSync(stateFile, "utf8"));
      JSON.parse(fs.readFileSync(jobFile, "utf8"));
      reads += 1;
      await new Promise((r) => setTimeout(r, 5));
    }
    const [pc, tc] = await Promise.all([pDone, tDone]);
    assert.equal(pc, 0);
    assert.equal(tc, 0);
    assert.ok(reads >= 1);

    const sJob = state.listJobs(root).find((j) => j.id === jobId);
    const fJob = state.readJobFile(jobFile);
    assert.equal(sJob.status, "completed");
    assert.equal(sJob.phase, "done");
    assert.equal(sJob.summary, "final-ok");
    assert.equal(fJob.status, "completed");
    assert.equal(fJob.phase, "done");
    assert.equal(fJob.summary, "final-ok");
  });
});

test("PROP-06(a) seeded stateful fuzz: valid JSON, no lost updates, no fn(false), no .tmp, and terminal monotonicity", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  let seed = Number(process.env.PBT_SEED ?? 0x13572468) >>> 0;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  await withTempState((root) => {
    const ids = ["pbt-1", "pbt-2", "pbt-3", "pbt-4"];
    const terminalExpected = new Map();
    for (const id of ids) {
      state.updateJobRecord(root, id, { id, status: "running", phase: "init", seq: 0 }, { createJobFile: true });
    }
    const stateFile = state.resolveStateFile(root);
    const lockPath = `${stateFile}.lock`;
    const ownerPath = path.join(lockPath, "owner.json");

    for (let step = 0; step < 120; step += 1) {
      const id = ids[Math.floor(nextRand() * ids.length)];
      const r = nextRand();

      if (r < 0.35) {
        const nextSeq = step + 1;
        state.updateJobRecord(root, id, { id, status: "running", phase: `step-${nextSeq}`, seq: nextSeq });
      } else if (r < 0.5) {
        state.updateJobRecord(root, id, (rec) => ({ ...rec, status: "running", phase: `mut-${step}` }));
      } else if (r < 0.65) {
        const current = terminalExpected.get(id);
        const status = nextRand() < 0.5 ? "completed" : "cancelled";
        if (current !== "completed") {
          if (!current || status === "completed") {
            terminalExpected.set(id, status);
          }
        }
        state.updateJobRecord(root, id, {
          id,
          status,
          phase: status === "completed" ? "done" : "cancelled",
          pid: null,
          completedAt: `2026-12-29T00:00:${String(step % 60).padStart(2, "0")}.000Z`
        });
      } else if (r < 0.78) {
        // Exception inside lock must always clean up lock directory.
        assert.throws(
          () =>
            state.withStateLock(root, () => {
              throw new Error("pbt-injected-err");
            }),
          /pbt-injected-err/
        );
        assert.equal(fs.existsSync(lockPath), false, `seed=${seed} step=${step}: lock leaked after throw`);
      } else if (r < 0.9) {
        // Live lock timeout: fn(false) must NEVER be called and foreign nonce must remain intact.
        fs.mkdirSync(lockPath);
        const nonce = `live-${step}`;
        fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, nonce }));
        let fnCalled = false;
        try {
          assert.throws(
            () =>
              state.withStateLock(
                root,
                () => {
                  fnCalled = true;
                },
                { timeoutMs: 25, pollMs: 5 }
              ),
            (err) => err instanceof state.StateLockTimeoutError
          );
          assert.equal(fnCalled, false, `seed=${seed} step=${step}: fn(false) was called!`);
          assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).nonce, nonce);
        } finally {
          fs.unlinkSync(ownerPath);
          fs.rmdirSync(lockPath);
        }
      } else {
        // Stale dead PID lock reclaimed cleanly.
        fs.mkdirSync(lockPath);
        fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: `dead-${step}` }));
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(lockPath, old, old);
        state.withStateLock(
          root,
          (held) => {
            assert.equal(held, true);
          },
          { timeoutMs: 200, pollMs: 5, staleMs: 20 }
        );
        assert.equal(fs.existsSync(lockPath), false);
      }

      // Check invariants after every step.
      const parsedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal(parsedState.jobs.length, ids.length, `seed=${seed} step=${step}: lost job in state.json`);
      for (const jid of ids) {
        const sRow = parsedState.jobs.find((j) => j.id === jid);
        const fRow = JSON.parse(fs.readFileSync(state.resolveJobFile(root, jid), "utf8"));
        if (terminalExpected.has(jid)) {
          const expected = terminalExpected.get(jid);
          assert.equal(sRow.status, expected, `seed=${seed} step=${step}: state.json rolled back ${jid}`);
          assert.equal(fRow.status, expected, `seed=${seed} step=${step}: jobFile rolled back ${jid}`);
        }
      }
      assert.equal(fs.readdirSync(state.resolveStateDir(root)).filter((f) => f.endsWith(".tmp")).length, 0);
      assert.equal(fs.readdirSync(path.dirname(state.resolveJobFile(root, ids[0]))).filter((f) => f.endsWith(".tmp")).length, 0);
    }
  });
});

// @ФТ-11: атомарность state.json / jobFile и надёжные блокировки withStateLock (PROP-06(a))
test("withStateLock reclaims stale ownerless lock with orphaned dead owner.*.tmp and refuses live/fresh owner.*.tmp", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  await withTempState((root) => {
    state.ensureStateDir(root);
    const lockPath = `${state.resolveStateFile(root)}.lock`;
    const deadTmp = path.join(lockPath, "owner.2147483600.dead.tmp");
    const old = new Date(Date.now() - 60_000);

    // 1. Stale orphan owner.2147483600.dead.tmp without owner.json is reclaimed safely.
    fs.mkdirSync(lockPath);
    fs.writeFileSync(deadTmp, JSON.stringify({ pid: 2_147_483_600, nonce: "dead" }));
    fs.utimesSync(deadTmp, old, old);
    fs.utimesSync(lockPath, old, old);

    const acquired = state.withStateLock(root, (held) => held, { timeoutMs: 250, pollMs: 5, staleMs: 20 });
    assert.equal(acquired, true);
    assert.equal(fs.existsSync(lockPath), false);

    // 2. Orphan tmp owned by a LIVE pid is NOT reclaimed even if mtime is stale.
    const liveTmp = path.join(lockPath, `owner.${process.pid}.abcd.tmp`);
    fs.mkdirSync(lockPath);
    fs.writeFileSync(liveTmp, JSON.stringify({ pid: process.pid, nonce: "abcd" }));
    fs.utimesSync(liveTmp, old, old);
    fs.utimesSync(lockPath, old, old);
    try {
      assert.throws(
        () => state.withStateLock(root, () => {}, { timeoutMs: 40, pollMs: 5, staleMs: 10 }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(fs.existsSync(liveTmp), true, "live owner tmp must not be deleted");
    } finally {
      fs.unlinkSync(liveTmp);
      fs.rmdirSync(lockPath);
    }

    // 3. Fresh orphan dead-pid tmp (entry mtime <= staleMs) is NOT reclaimed prematurely.
    fs.mkdirSync(lockPath);
    fs.writeFileSync(deadTmp, JSON.stringify({ pid: 2_147_483_600, nonce: "dead" }));
    fs.utimesSync(lockPath, old, old);
    try {
      assert.throws(
        () => state.withStateLock(root, () => {}, { timeoutMs: 40, pollMs: 5, staleMs: 5_000 }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(fs.existsSync(deadTmp), true, "fresh tmp must not be deleted before staleMs");
    } finally {
      fs.unlinkSync(deadTmp);
      fs.rmdirSync(lockPath);
    }
  });
});

test("PROP-06(a): concurrent disjoint-field updateJobRecord writers on the SAME jobId preserve all fields", async () => {
  const { spawn } = await import("node:child_process");
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  await withTempState(async (root, dataDir) => {
    const jobId = "shared-disjoint-job";
    state.updateJobRecord(root, jobId, { id: jobId, status: "running", phase: "init" }, { createJobFile: true });

    const script = `
      import { updateJobRecord } from "${path.resolve("plugins/pi/scripts/lib/state.mjs")}";
      const [root, id, field] = [process.argv[1], process.argv[2], process.argv[3]];
      for (let i = 0; i < 15; i += 1) {
        updateJobRecord(root, id, { id, [field]: field + "-" + i });
      }
    `;
    const fields = ["fieldA", "fieldB", "fieldC", "fieldD"];
    const children = fields.map((field) =>
      spawn(process.execPath, ["--input-type=module", "-e", script, root, jobId, field], {
        env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
        stdio: ["ignore", "ignore", "pipe"]
      })
    );
    const stderrs = children.map(() => "");
    children.forEach((child, idx) => {
      child.stderr.on("data", (chunk) => {
        stderrs[idx] += String(chunk);
      });
    });
    const codes = await Promise.all(children.map((c) => new Promise((r) => c.on("close", r))));
    assert.deepEqual(codes, fields.map(() => 0), stderrs.filter(Boolean).join("\n"));

    const stateJob = state.listJobs(root).find((j) => j.id === jobId);
    const fileJob = state.readJobFile(state.resolveJobFile(root, jobId));
    for (const field of fields) {
      assert.equal(stateJob[field], `${field}-14`, `state.json lost ${field}`);
      assert.equal(fileJob[field], `${field}-14`, `jobFile lost ${field}`);
    }
  });
});

test("withStateLock never overwrites reclaimed owner.json or evicts live reclaim lock", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  await withTempState((root) => {
    state.ensureStateDir(root);
    const lockPath = `${state.resolveStateFile(root)}.lock`;
    const ownerPath = path.join(lockPath, "owner.json");
    const reclaimPath = `${lockPath}.reclaim`;

    // 1. Process A stalls between mkdirSync(lockPath) and writeLockOwnerExclusive;
    // Process B reclaims the empty dir and writes its own owner.json before A resumes.
    let stalledOnce = false;
    const stallFs = {
      ...fs,
      writeFileSync(target, data, opts) {
        if (!stalledOnce && target.startsWith(lockPath) && target.endsWith(".tmp")) {
          stalledOnce = true;
          fs.rmdirSync(lockPath);
          fs.mkdirSync(lockPath);
          fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, nonce: "winner-B" }));
        }
        return fs.writeFileSync(target, data, opts);
      }
    };
    let stalledFnCalled = false;
    try {
      assert.throws(
        () =>
          state.withStateLock(
            root,
            () => {
              stalledFnCalled = true;
            },
            { timeoutMs: 40, pollMs: 5, staleMs: 5_000, fsImpl: stallFs }
          ),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(stalledFnCalled, false, "stalled process must not enter critical section");
      assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).nonce, "winner-B");
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
    }

    // 2. Live PID owning reclaimPath protects it from eviction even when aged > 2 * staleMs;
    // dead PID owning reclaimPath IS cleaned up so the stale lock can be reclaimed.
    const old = new Date(Date.now() - 60_000);
    fs.mkdirSync(lockPath);
    fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-lock" }));
    fs.utimesSync(lockPath, old, old);
    fs.mkdirSync(reclaimPath);
    fs.writeFileSync(path.join(reclaimPath, "owner.json"), JSON.stringify({ pid: process.pid, nonce: "live-reclaimer" }));
    fs.utimesSync(reclaimPath, old, old);
    try {
      assert.throws(
        () => state.withStateLock(root, () => {}, { timeoutMs: 40, pollMs: 5, staleMs: 10 }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(fs.existsSync(reclaimPath), true, "live reclaimer dir must not be evicted");
    } finally {
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    }

    // Replace reclaim owner with a dead PID -> should reclaim both reclaimPath and lockPath.
    fs.mkdirSync(reclaimPath);
    fs.writeFileSync(path.join(reclaimPath, "owner.json"), JSON.stringify({ pid: 2_147_483_600, nonce: "dead-reclaimer" }));
    fs.utimesSync(reclaimPath, old, old);
    const acquired = state.withStateLock(root, (held) => held, { timeoutMs: 250, pollMs: 5, staleMs: 10 });
    assert.equal(acquired, true);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(reclaimPath), false);

    // 3. Stalled reclaimer resuming right before rmdirSync(lockPath) must NOT delete a newly created lockPath.
    fs.mkdirSync(lockPath);
    fs.utimesSync(lockPath, old, old);
    let swappedOnce = false;
    let newLockIno = null;
    const swapFs = {
      ...fs,
      readdirSync(target, opts) {
        const entries = fs.readdirSync(target, opts);
        if (!swappedOnce && target === lockPath) {
          swappedOnce = true;
          fs.rmdirSync(lockPath);
          fs.mkdirSync(lockPath);
          newLockIno = fs.statSync(lockPath).ino;
        }
        return entries;
      }
    };
    try {
      assert.throws(
        () => state.withStateLock(root, () => {}, { timeoutMs: 40, pollMs: 5, staleMs: 1_000, fsImpl: swapFs }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(fs.existsSync(lockPath), true, "stalled reclaimer must not rmdir newly created lockPath");
      assert.equal(fs.statSync(lockPath).ino, newLockIno, "new lockPath inode must stay intact");
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    }
  });
});

test("tryReclaimStaleLock TOCTOU: preserves new lock on inode swap, nonce swap, or busy .reclaim (@ФТ-11 @S-13)", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  await withTempState((root) => {
    state.ensureStateDir(root);
    const lockPath = `${state.resolveStateFile(root)}.lock`;
    const ownerPath = path.join(lockPath, "owner.json");
    const reclaimPath = `${lockPath}.reclaim`;
    const old = new Date(Date.now() - 60_000);

    // 1. Inode changes between initial stat/age check and confirmedStat (same dead owner nonce):
    // new lockPath (new inode) must remain untouched.
    fs.mkdirSync(lockPath);
    fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-old" }));
    fs.utimesSync(lockPath, old, old);
    const oldIno = fs.statSync(lockPath).ino;
    let swappedInode = false;
    let newIno = null;
    const inodeSwapFs = {
      ...fs,
      mkdirSync(target, opts) {
        if (!swappedInode && target === reclaimPath) {
          swappedInode = true;
          const altDir = `${lockPath}.swap-tmp`;
          fs.mkdirSync(altDir);
          fs.writeFileSync(path.join(altDir, "owner.json"), JSON.stringify({ pid: 2_147_483_600, nonce: "dead-old" }));
          fs.utimesSync(altDir, old, old);
          newIno = fs.statSync(altDir).ino;
          fs.rmSync(lockPath, { recursive: true, force: true });
          fs.renameSync(altDir, lockPath);
        }
        return fs.mkdirSync(target, opts);
      }
    };
    try {
      assert.throws(
        () => state.withStateLock(root, () => {}, { timeoutMs: 15, pollMs: 30, staleMs: 10, fsImpl: inodeSwapFs }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.notEqual(newIno, oldIno, "swap directory must have a distinct inode");
      assert.equal(fs.existsSync(lockPath), true, "new lock after inode swap must remain");
      assert.equal(fs.statSync(lockPath).ino, newIno);
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    }

    // 2. Nonce changes on same inode between initialOwner and confirmedOwner:
    // lock with new nonce must remain untouched on disk.
    fs.mkdirSync(lockPath);
    fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-old" }));
    fs.utimesSync(lockPath, old, old);
    let swappedNonce = false;
    const nonceSwapFs = {
      ...fs,
      mkdirSync(target, opts) {
        if (!swappedNonce && target === reclaimPath) {
          swappedNonce = true;
          fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "new-foreign-nonce" }));
        }
        return fs.mkdirSync(target, opts);
      }
    };
    try {
      assert.throws(
        () => state.withStateLock(root, () => {}, { timeoutMs: 15, pollMs: 30, staleMs: 10, fsImpl: nonceSwapFs }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(fs.existsSync(lockPath), true, "lock with new nonce must remain");
      assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).nonce, "new-foreign-nonce");
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    }

    // 3. Busy fresh .reclaim dir prevents eviction of lockPath and keeps .reclaim untouched.
    fs.mkdirSync(lockPath);
    fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-old" }));
    fs.utimesSync(lockPath, old, old);
    fs.mkdirSync(reclaimPath);
    fs.writeFileSync(path.join(reclaimPath, "owner.json"), JSON.stringify({ pid: process.pid, nonce: "busy-reclaim" }));
    try {
      assert.throws(
        () => state.withStateLock(root, () => {}, { timeoutMs: 40, pollMs: 5, staleMs: 5_000 }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(fs.existsSync(reclaimPath), true);
      assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).nonce, "dead-old");
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    }
  });
});

test("removeOwnedLockDir unlinks owner.*.tmp before owner.json regardless of readdirSync order", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");

  await withTempState((root) => {
    state.ensureStateDir(root);
    const lockPath = `${state.resolveStateFile(root)}.lock`;
    const ownerPath = path.join(lockPath, "owner.json");
    const tmpName = "owner.12345.deadbeef.tmp";
    const tmpPath = path.join(lockPath, tmpName);
    const reclaimPath = `${lockPath}.reclaim`;
    const reclaimOwnerPath = path.join(reclaimPath, "owner.json");
    const reclaimTmpName = "owner.99999.deadbeef.tmp";
    const reclaimTmpPath = path.join(reclaimPath, reclaimTmpName);
    const old = new Date(Date.now() - 60_000);

    // 1. Stale lockPath with both owner.json and owner.*.tmp, readdirSync returning owner.json first.
    fs.mkdirSync(lockPath);
    fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-owner" }));
    fs.writeFileSync(tmpPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-owner" }));
    fs.utimesSync(lockPath, old, old);

    const unlinked = [];
    const orderedFs = {
      ...fs,
      readdirSync(target, opts) {
        const entries = fs.readdirSync(target, opts);
        if (target === lockPath) {
          return ["owner.json", tmpName];
        }
        if (target === reclaimPath) {
          return ["owner.json", reclaimTmpName];
        }
        return entries;
      },
      unlinkSync(target) {
        unlinked.push(target);
        return fs.unlinkSync(target);
      }
    };

    try {
      const acquired = state.withStateLock(root, (held) => held, {
        timeoutMs: 250,
        pollMs: 5,
        staleMs: 10,
        fsImpl: orderedFs
      });
      assert.equal(acquired, true);
      assert.equal(fs.existsSync(lockPath), false);
      const tmpIdx = unlinked.indexOf(tmpPath);
      const ownerIdx = unlinked.indexOf(ownerPath);
      assert.notEqual(tmpIdx, -1, "owner.*.tmp must be unlinked");
      assert.notEqual(ownerIdx, -1, "owner.json must be unlinked");
      assert.ok(tmpIdx < ownerIdx, "owner.*.tmp must be unlinked before owner.json");
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    }

    // 2. Stale .reclaim dir with both owner.json and owner.*.tmp is also cleaned up completely.
    fs.mkdirSync(lockPath);
    fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-lock" }));
    fs.utimesSync(lockPath, old, old);
    fs.mkdirSync(reclaimPath);
    fs.writeFileSync(reclaimOwnerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-reclaim" }));
    fs.writeFileSync(reclaimTmpPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-reclaim" }));
    fs.utimesSync(reclaimPath, old, old);

    try {
      const acquired = state.withStateLock(root, (held) => held, {
        timeoutMs: 250,
        pollMs: 5,
        staleMs: 10,
        fsImpl: orderedFs
      });
      assert.equal(acquired, true);
      assert.equal(fs.existsSync(lockPath), false);
      assert.equal(fs.existsSync(reclaimPath), false);
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    }

    // 3. Ownership swap before unlinking owner.*.tmp aborts removal and preserves new owner.
    fs.mkdirSync(lockPath);
    fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-old" }));
    fs.writeFileSync(tmpPath, JSON.stringify({ pid: 2_147_483_600, nonce: "dead-old" }));
    fs.utimesSync(lockPath, old, old);

    let hijacked = false;
    const hijackFs = {
      ...fs,
      readdirSync(target, opts) {
        if (!hijacked && target === lockPath) {
          hijacked = true;
          fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, nonce: "live-hijacker" }));
          return ["owner.json", tmpName];
        }
        return fs.readdirSync(target, opts);
      }
    };
    try {
      assert.throws(
        () => state.withStateLock(root, () => {}, { timeoutMs: 40, pollMs: 5, staleMs: 10, fsImpl: hijackFs }),
        (err) => err instanceof state.StateLockTimeoutError
      );
      assert.equal(fs.existsSync(tmpPath), true, "hijacked lock's files must remain untouched");
      assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).nonce, "live-hijacker");
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    }
  });
});

test("B-12/B-13/B-15: terminal guard protects usage/errorMessage; withStateLock rejects async fn; writeFileAtomic uses wx and fsImpl", async () => {
  const state = await import("../plugins/pi/scripts/lib/state.mjs");
  await withTempState((root) => {
    const completedAt = "2026-12-29T00:00:00.000Z";
    // B-12: delayed progress with usage and late failed with errorMessage cannot overwrite completed fields.
    state.updateJobRecord(
      root,
      "job-usage-guard",
      { id: "job-usage-guard", status: "completed", phase: "done", pid: null, completedAt, usage: { input: 10, output: 20 } },
      { createJobFile: true }
    );
    state.updateJobRecord(root, "job-usage-guard", { id: "job-usage-guard", phase: "working", usage: { input: 999 } });
    state.updateJobRecord(root, "job-usage-guard", {
      id: "job-usage-guard",
      status: "failed",
      phase: "failed",
      errorMessage: "late boom",
      completedAt: "2026-12-29T01:00:00.000Z"
    });
    const compState = state.listJobs(root).find((j) => j.id === "job-usage-guard");
    const compFile = state.readJobFile(state.resolveJobFile(root, "job-usage-guard"));
    assert.deepEqual(compState.usage, { input: 10, output: 20 });
    assert.deepEqual(compFile.usage, { input: 10, output: 20 });
    assert.equal("errorMessage" in compState, false);
    assert.equal("errorMessage" in compFile, false);
    assert.equal(compState.status, "completed");
    assert.equal(compFile.status, "completed");

    // B-12: failed/cancelled also protect usage/errorMessage against delayed non-terminal progress patches
    // (while keeping the PROP-06(a) lattice where `completed` remains strictly sticky over failed/cancelled).
    state.updateJobRecord(
      root,
      "job-fail-guard",
      { id: "job-fail-guard", status: "failed", phase: "failed", pid: null, completedAt, usage: { input: 3 }, errorMessage: "real crash" },
      { createJobFile: true }
    );
    state.updateJobRecord(root, "job-fail-guard", { id: "job-fail-guard", phase: "working", usage: { input: 888 }, errorMessage: "late noise" });
    assert.deepEqual(state.listJobs(root).find((j) => j.id === "job-fail-guard").usage, { input: 3 });
    assert.equal(state.readJobFile(state.resolveJobFile(root, "job-fail-guard")).errorMessage, "real crash");
    assert.equal(state.listJobs(root).find((j) => j.id === "job-fail-guard").status, "failed");

    // B-13: async/thenable callback passed to withStateLock throws TypeError and still releases lock.
    assert.throws(
      () => state.withStateLock(root, async () => "oops"),
      /must be synchronous/i
    );
    assert.equal(fs.existsSync(`${state.resolveStateFile(root)}.lock`), false);

    // B-15: writeFileAtomic uses "wx" flag and invokes fsImpl.unlinkSync on error cleanup.
    const target = path.join(root, "atomic-wx.json");
    const openFlags = [];
    const unlinked = [];
    const wxSpyFs = {
      ...fs,
      openSync: (p, flag, mode) => {
        openFlags.push(flag);
        return fs.openSync(p, flag, mode);
      },
      writeSync: () => {
        throw new Error("boom");
      },
      unlinkSync: (p) => {
        unlinked.push(p);
        return fs.unlinkSync(p);
      }
    };
    assert.throws(() => state.writeFileAtomic(target, "{}\n", { fsImpl: wxSpyFs }), /boom/);
    assert.deepEqual(openFlags, ["wx"]);
    assert.equal(unlinked.length, 1, "cleanup must go through fsImpl.unlinkSync");
    assert.ok(unlinked[0].endsWith(".tmp"));
  });
});
