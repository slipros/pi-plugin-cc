import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  EGRESS_LABEL,
  EGRESS_JOB_LABEL,
  EGRESS_ROLE_LABEL,
  EGRESS_RELAY_ROLE,
  cleanSandboxResources,
  cleanupEgressForJob,
  openEgressProxy
} from "../plugins/pi/scripts/lib/egress-proxy.mjs";
import { createProgressReporter } from "../plugins/pi/scripts/lib/jobs.mjs";
import { awaitSandboxSlot, normalizeSandbox } from "../plugins/pi/scripts/lib/sandbox.mjs";
import * as state from "../plugins/pi/scripts/lib/state.mjs";

function createLcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function createMockDocker({ failRelayOnCreate = false } = {}) {
  const networks = new Map();
  const containers = new Map();
  let failOnce = failRelayOnCreate;

  const parseCreateFlags = (args) => {
    let name = null;
    let network = null;
    const labels = {};
    let internal = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--name") name = args[++i];
      else if (arg === "--network") network = args[++i];
      else if (arg === "--internal") internal = true;
      else if (arg === "--label") {
        const kv = String(args[++i] ?? "");
        const eq = kv.indexOf("=");
        if (eq === -1) labels[kv] = "";
        else labels[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
    }
    return { name, network, labels, internal };
  };

  const matchFilters = (labels, filters) =>
    filters.every((expr) => {
      const raw = expr.startsWith("label=") ? expr.slice("label=".length) : expr;
      const eq = raw.indexOf("=");
      if (eq === -1) return Object.hasOwn(labels, raw);
      return labels[raw.slice(0, eq)] === raw.slice(eq + 1);
    });

  const runDocker = (_cmd, args) => {
    const sub = args[0];
    if (sub === "network" && args[1] === "create") {
      const name = args.at(-1);
      const { labels, internal } = parseCreateFlags(args.slice(2, -1));
      if (networks.has(name)) {
        return { status: 1, stdout: "", stderr: "network exists" };
      }
      networks.set(name, { name, internal, labels });
      return { status: 0, stdout: `${name}\n`, stderr: "" };
    }
    if (sub === "network" && args[1] === "ls") {
      const filters = [];
      for (let i = 2; i < args.length; i += 1) {
        if (args[i] === "--filter") filters.push(args[++i]);
      }
      const lines = [...networks.values()]
        .filter((n) => matchFilters(n.labels, filters))
        .map((n) => {
          const rawLabels = Object.entries(n.labels).map(([k, v]) => `${k}=${v}`).join(",");
          return `${n.name}\t${rawLabels}`;
        });
      return { status: 0, stdout: lines.join("\n"), stderr: "" };
    }
    if (sub === "network" && args[1] === "inspect") {
      const name = args.at(-1);
      const net = networks.get(name);
      if (!net) return { status: 1, stdout: "", stderr: "No such network" };
      if (args.includes("{{.Internal}}")) return { status: 0, stdout: `${net.internal}\n`, stderr: "" };
      if (args.includes("{{json .Labels}}")) return { status: 0, stdout: `${JSON.stringify(net.labels)}\n`, stderr: "" };
      if (args.includes("{{json .Containers}}")) {
        const attached = {};
        for (const c of containers.values()) {
          if (c.networks.has(name)) attached[c.name] = { Name: c.name };
        }
        return { status: 0, stdout: `${JSON.stringify(attached)}\n`, stderr: "" };
      }
      return { status: 0, stdout: JSON.stringify([{ Name: net.name, Labels: net.labels }]), stderr: "" };
    }
    if (sub === "network" && args[1] === "rm") {
      for (const name of args.slice(2)) {
        if (!networks.has(name)) return { status: 1, stdout: "", stderr: "No such network" };
        networks.delete(name);
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    if (sub === "create") {
      if (failOnce) {
        failOnce = false;
        return { status: 1, stdout: "", stderr: "injected relay create failure" };
      }
      const { name, network, labels } = parseCreateFlags(args.slice(1));
      const cName = name ?? `c-${containers.size + 1}`;
      containers.set(cName, {
        name: cName,
        status: "Created",
        image: "pi-sandbox-agent:latest",
        labels,
        networks: new Set(network ? [network] : [])
      });
      return { status: 0, stdout: `${cName}\n`, stderr: "" };
    }
    if (sub === "start") {
      const cName = args.at(-1);
      const c = containers.get(cName);
      if (!c) return { status: 1, stdout: "", stderr: "no such container" };
      c.status = "Up 1 second";
      return { status: 0, stdout: cName, stderr: "" };
    }
    if (sub === "network" && args[1] === "connect") {
      const net = args.at(-2);
      const cName = args.at(-1);
      const c = containers.get(cName);
      if (c) c.networks.add(net);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (sub === "ps") {
      const filters = [];
      for (let i = 1; i < args.length; i += 1) {
        if (args[i] === "--filter") filters.push(args[++i]);
      }
      const lines = [...containers.values()]
        .filter((c) => matchFilters(c.labels, filters))
        .map((c) => {
          const rawLabels = Object.entries(c.labels).map(([k, v]) => `${k}=${v}`).join(",");
          return `${c.name}\t${c.status}\t${c.image}\t${rawLabels}`;
        });
      return { status: 0, stdout: lines.join("\n"), stderr: "" };
    }
    if (sub === "inspect") {
      const name = args.at(-1);
      const c = containers.get(name);
      if (!c) return { status: 1, stdout: "", stderr: "No such object" };
      const nets = {};
      for (const n of c.networks) nets[n] = {};
      if (args.includes("{{.State.Running}}")) {
        return { status: 0, stdout: `${/^Up\b/i.test(c.status)}\n`, stderr: "" };
      }
      if (args.includes("{{json .Config.Labels}}")) {
        return { status: 0, stdout: `${JSON.stringify(c.labels)}\n`, stderr: "" };
      }
      if (args.includes("{{json .NetworkSettings.Networks}}")) {
        return { status: 0, stdout: `${JSON.stringify(nets)}\n`, stderr: "" };
      }
      return {
        status: 0,
        stdout: JSON.stringify([
          {
            Name: `/${c.name}`,
            Config: { Labels: c.labels },
            NetworkSettings: { Networks: nets }
          }
        ]),
        stderr: ""
      };
    }
    if (sub === "rm") {
      for (const name of args.slice(1).filter((a) => !a.startsWith("-"))) {
        containers.delete(name);
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  return {
    networks,
    containers,
    runDocker,
    setFailRelayOnce: (v) => {
      failOnce = v;
    }
  };
}

test("PROP-05 multi-seed stateful PBT: pi-egress-* networks & relays <= K slots, 0 when idle, strict label-only clean (@ФТ-11, @S-12)", async () => {
  const prevTrace = process.env.WORKFLOW_TRACE;
  const prevTmp = process.env.TMPDIR;
  const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wave-a-p05-tmp-"));
  process.env.WORKFLOW_TRACE = "0";
  process.env.TMPDIR = isolatedTmp;

  const baseSeed = Number(process.env.PBT_SEED ?? 0x41a9c301) >>> 0;
  const seeds = [baseSeed, (baseSeed + 101) >>> 0, (baseSeed + 202) >>> 0];
  const K = 3;

  try {
    for (const seed of seeds) {
      const rand = createLcg(seed);
      const profileName = `wave-a-pbt-p05-${process.pid}-${seed}`;
      const sandbox = normalizeSandbox({
        mode: "docker",
        profileName,
        maxConcurrent: K,
        egress: { enabled: true, allow: ["pypi.org", "registry.npmjs.org"] }
      });
      const docker = createMockDocker();

      // Unlabeled and third-party resources MUST remain untouched across all cleanSandboxResources calls ([D-09]).
      docker.networks.set("pi-egress-legacy-unlabeled", { name: "pi-egress-legacy-unlabeled", internal: true, labels: {} });
      docker.networks.set("qa-pro4570_isolated", { name: "qa-pro4570_isolated", internal: true, labels: { "com.docker.compose.project": "qa-pro4570" } });
      docker.containers.set("legacy-unlabeled-relay", {
        name: "legacy-unlabeled-relay",
        status: "Up 2 hours",
        image: "alpine",
        labels: {},
        networks: new Set(["pi-egress-legacy-unlabeled"])
      });

      const active = new Map();
      let seq = 1;
      let stats = { normal: 0, cancel: 0, abortSig: 0, relayFail: 0, kill9Clean: 0, slotTimeout: 0 };

      const countLabeledNets = () => [...docker.networks.values()].filter((n) => n.labels[EGRESS_LABEL] === "1").length;
      const countLabeledRelays = () =>
        [...docker.containers.values()].filter(
          (c) => c.labels[EGRESS_LABEL] === "1" && c.labels[EGRESS_ROLE_LABEL] === EGRESS_RELAY_ROLE
        ).length;

      try {
        for (let step = 0; step < 90; step += 1) {
          const r = rand();
          if (r < 0.48) {
            if (active.size < K) {
              await new Promise((resolve) => setTimeout(resolve, 2));
              const slot = await awaitSandboxSlot(sandbox, { timeoutMs: 200, pollMs: 5 });
              const jobId = `pbt-p05-${seed}-${seq++}`;
              const injectAbort = rand() < 0.15;
              const injectRelayFail = !injectAbort && rand() < 0.18;

              if (injectAbort || injectRelayFail) {
                const ac = new AbortController();
                if (injectAbort) ac.abort(new Error("SIGTERM"));
                if (injectRelayFail) docker.setFailRelayOnce(true);
                const netsBefore = countLabeledNets();
                const relaysBefore = countLabeledRelays();
                try {
                  await assert.rejects(
                    async () => {
                      const egress = await openEgressProxy(sandbox, null, {
                        jobId,
                        runDocker: docker.runDocker,
                        signal: ac.signal
                      });
                      await egress?.close().catch(() => {});
                    },
                    injectAbort ? /SIGTERM/ : /injected relay create failure/,
                    `seed=${seed} step=${step}: expected openEgressProxy to reject (${injectAbort ? "abort" : "relayFail"})`
                  );
                  assert.equal(countLabeledNets(), netsBefore, `seed=${seed} step=${step}: failed open leaked net`);
                  assert.equal(countLabeledRelays(), relaysBefore, `seed=${seed} step=${step}: failed open leaked relay`);
                  if (injectAbort) stats.abortSig += 1;
                  if (injectRelayFail) stats.relayFail += 1;
                } finally {
                  docker.setFailRelayOnce(false);
                  slot.release();
                }
              } else {
                let egress = null;
                try {
                  egress = await openEgressProxy(sandbox, null, {
                    jobId,
                    runDocker: docker.runDocker
                  });
                  const sbName = `sb-${jobId}`;
                  docker.runDocker("docker", [
                    "create",
                    "--name",
                    sbName,
                    "--label",
                    `${EGRESS_LABEL}=1`,
                    "--label",
                    `${EGRESS_JOB_LABEL}=${jobId}`
                  ]);
                  docker.runDocker("docker", ["start", sbName]);
                  active.set(jobId, {
                    id: jobId,
                    slot,
                    egress,
                    containerName: sbName,
                    egressNetwork: egress.network,
                    egressRelay: egress.relayContainer
                  });
                } catch (err) {
                  await egress?.close().catch(() => {});
                  slot.release();
                  throw err;
                }
              }
            } else {
              const netsBefore = countLabeledNets();
              const relaysBefore = countLabeledRelays();
              await assert.rejects(awaitSandboxSlot(sandbox, { timeoutMs: 0, pollMs: 5 }));
              assert.equal(countLabeledNets(), netsBefore, `seed=${seed} step=${step}: saturated slot wait leaked net`);
              assert.equal(countLabeledRelays(), relaysBefore, `seed=${seed} step=${step}: saturated slot wait leaked relay`);
              stats.slotTimeout += 1;
            }
          } else if (active.size > 0 && r < 0.65) {
            const [jobId, entry] = [...active.entries()][Math.floor(rand() * active.size)];
            active.delete(jobId);
            docker.runDocker("docker", ["rm", "-f", entry.containerName]);
            await entry.egress.close();
            entry.slot.release();
            stats.normal += 1;
          } else if (active.size > 0 && r < 0.80) {
            const [jobId, entry] = [...active.entries()][Math.floor(rand() * active.size)];
            active.delete(jobId);
            docker.runDocker("docker", ["rm", "-f", entry.containerName]);
            const firstCleanup = cleanupEgressForJob(
              { jobId, networkName: entry.egressNetwork, relayName: entry.egressRelay },
              docker.runDocker
            );
            assert.deepEqual(
              firstCleanup.removedRelays,
              [entry.egressRelay],
              `seed=${seed} step=${step}: cancel did not remove relay ${entry.egressRelay}`
            );
            assert.deepEqual(
              firstCleanup.removedNetworks,
              [entry.egressNetwork],
              `seed=${seed} step=${step}: cancel did not remove network ${entry.egressNetwork}`
            );
            assert.equal(
              docker.networks.has(entry.egressNetwork),
              false,
              `seed=${seed} step=${step}: cancel left network ${entry.egressNetwork}`
            );
            assert.equal(
              docker.containers.has(entry.egressRelay),
              false,
              `seed=${seed} step=${step}: cancel left relay ${entry.egressRelay}`
            );
            // Idempotent repeat call
            const repeatCleanup = cleanupEgressForJob(
              { jobId, networkName: entry.egressNetwork, relayName: entry.egressRelay },
              docker.runDocker
            );
            assert.deepEqual(repeatCleanup, { removedRelays: [], removedNetworks: [] });
            assert.equal(docker.networks.has(entry.egressNetwork), false);
            assert.equal(docker.containers.has(entry.egressRelay), false);
            await entry.egress.close();
            entry.slot.release();
            stats.cancel += 1;
          } else if (active.size > 0 && r < 0.92) {
            // Emergency kill -9: sandbox container disappears; relay + net stay orphaned until cleanSandboxResources.
            const [jobId, entry] = [...active.entries()][Math.floor(rand() * active.size)];
            active.delete(jobId);
            docker.runDocker("docker", ["rm", "-f", entry.containerName]);
            const swept = cleanSandboxResources({ all: false, activeJobs: [...active.values()], runDocker: docker.runDocker });
            assert.ok(swept.removedRelays.includes(entry.egressRelay), `seed=${seed} step=${step}: missed orphan relay`);
            assert.ok(swept.removedNetworks.includes(entry.egressNetwork), `seed=${seed} step=${step}: missed orphan net`);
            await entry.egress.close().catch(() => {});
            entry.slot.release();
            stats.kill9Clean += 1;
          } else {
            cleanSandboxResources({ all: false, activeJobs: [...active.values()], runDocker: docker.runDocker });
          }

          assert.ok(active.size <= K, `seed=${seed} step=${step}: occupied slots ${active.size} > ${K}`);
          assert.ok(countLabeledNets() <= active.size, `seed=${seed} step=${step}: nets > slots`);
          assert.ok(countLabeledRelays() <= active.size, `seed=${seed} step=${step}: relays > slots`);
          assert.equal(docker.networks.has("pi-egress-legacy-unlabeled"), true, `seed=${seed}: unlabeled net removed`);
          assert.equal(docker.networks.has("qa-pro4570_isolated"), true, `seed=${seed}: third-party net removed`);
          assert.equal(docker.containers.has("legacy-unlabeled-relay"), true, `seed=${seed}: unlabeled relay removed`);
        }

        // Drain all remaining active runs and check --all still preserves unlabeled resources ([D-09]).
        for (const [jobId, entry] of active.entries()) {
          docker.runDocker("docker", ["rm", "-f", entry.containerName]);
          await entry.egress.close();
          entry.slot.release();
          active.delete(jobId);
        }
        cleanSandboxResources({ all: true, activeJobs: [], runDocker: docker.runDocker });
        assert.equal(countLabeledNets(), 0, `seed=${seed}: drained labeled nets != 0`);
        assert.equal(countLabeledRelays(), 0, `seed=${seed}: drained labeled relays != 0`);
        assert.equal(docker.networks.has("pi-egress-legacy-unlabeled"), true);
        assert.equal(docker.networks.has("qa-pro4570_isolated"), true);
        assert.equal(docker.containers.has("legacy-unlabeled-relay"), true);
        assert.ok(
          stats.normal > 0 &&
            stats.cancel > 0 &&
            stats.abortSig > 0 &&
            stats.relayFail > 0 &&
            stats.kill9Clean > 0 &&
            stats.slotTimeout > 0,
          `seed=${seed}: insufficient branch diversity ${JSON.stringify(stats)}`
        );
      } finally {
        for (const entry of active.values()) {
          await entry.egress.close().catch(() => {});
          entry.slot.release();
        }
      }
    }
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    fs.rmSync(isolatedTmp, { recursive: true, force: true });
  }
});

test("PROP-06(a) multi-seed stateful PBT: withStateLock, writeFileAtomic, updateJobRecord & corrupt fail-closed (@ФТ-11, @S-13)", async () => {
  const baseSeed = Number(process.env.PBT_SEED ?? 0x9e3779b9) >>> 0;
  const seeds = [baseSeed, (baseSeed + 17) >>> 0, (baseSeed + 34) >>> 0];

  for (const seed of seeds) {
    const rand = createLcg(seed);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `wave-a-p06-${seed}-`));
    const workspaceRoot = path.join(tmp, "ws");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const prevData = process.env.CLAUDE_PLUGIN_DATA;
    process.env.CLAUDE_PLUGIN_DATA = dataDir;

    try {
      const jobIds = ["job-a", "job-b", "job-c", "job-d"];
      const terminalState = new Map();
      for (const id of jobIds) {
        state.updateJobRecord(workspaceRoot, id, { id, status: "running", phase: "init", count: 0 }, { createJobFile: true });
      }
      const stateFile = state.resolveStateFile(workspaceRoot);
      const lockPath = `${stateFile}.lock`;
      const ownerPath = path.join(lockPath, "owner.json");

      for (let step = 0; step < 120; step += 1) {
        const id = jobIds[Math.floor(rand() * jobIds.length)];
        const r = rand();

        if (r < 0.30) {
          // Regular progress patch (even on terminal jobs, completed/cancelled must never roll back).
          state.updateJobRecord(workspaceRoot, id, { id, phase: `tick-${step}`, count: step + 1 });
        } else if (r < 0.45) {
          // Explicit attempt to roll back to running.
          state.updateJobRecord(workspaceRoot, id, { id, status: "running", phase: `rollback-${step}` });
        } else if (r < 0.60) {
          // Terminal transition: completed is strictly sticky over failed/cancelled.
          const nextStatus = ["completed", "failed", "cancelled"][Math.floor(rand() * 3)];
          const prevTerm = terminalState.get(id);
          if (prevTerm !== "completed") {
            terminalState.set(id, nextStatus);
          }
          state.updateJobRecord(workspaceRoot, id, {
            id,
            status: nextStatus,
            phase: nextStatus === "completed" ? "done" : nextStatus,
            completedAt: `2026-12-29T01:00:${String(step % 60).padStart(2, "0")}.000Z`
          });
        } else if (r < 0.72) {
          // Simulated atomic write failure before rename -> target file stays valid & intact, 0 .tmp files.
          const targetFile = state.resolveJobFile(workspaceRoot, id);
          const beforeBytes = fs.readFileSync(targetFile, "utf8");
          const failStage = ["writeSync", "fsyncSync", "renameSync"][Math.floor(rand() * 3)];
          const faultyFs = {
            ...fs,
            [failStage]: () => {
              throw new Error(`injected-${failStage}`);
            }
          };
          assert.throws(
            () => state.writeFileAtomic(targetFile, '{"broken":true}', { fsImpl: faultyFs }),
            new RegExp(`injected-${failStage}`)
          );
          assert.equal(fs.readFileSync(targetFile, "utf8"), beforeBytes, `seed=${seed} step=${step}: writeFileAtomic corrupted target`);
        } else if (r < 0.84) {
          // Live lock held -> StateLockTimeoutError, fn(false) NEVER called, foreign owner untouched.
          fs.mkdirSync(lockPath);
          const nonce = `foreign-${seed}-${step}`;
          fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, nonce }));
          let called = false;
          try {
            assert.throws(
              () =>
                state.withStateLock(
                  workspaceRoot,
                  () => {
                    called = true;
                  },
                  { timeoutMs: 25, pollMs: 5 }
                ),
              (err) => err instanceof state.StateLockTimeoutError
            );
            assert.equal(called, false, `seed=${seed} step=${step}: fn(false) invoked!`);
            assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).nonce, nonce);
          } finally {
            fs.unlinkSync(ownerPath);
            fs.rmdirSync(lockPath);
          }
        } else if (r < 0.93) {
          // Same-PID different-nonce swap inside critical section must NOT unlink foreign lock.
          let swapped = false;
          const foreignNonce = `swapped-${seed}-${step}`;
          state.withStateLock(workspaceRoot, (held) => {
            assert.equal(held, true);
            fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, nonce: foreignNonce }));
            swapped = true;
          });
          assert.equal(swapped, true);
          assert.equal(fs.existsSync(ownerPath), true, `seed=${seed} step=${step}: foreign nonce was removed!`);
          assert.equal(JSON.parse(fs.readFileSync(ownerPath, "utf8")).nonce, foreignNonce);
          fs.unlinkSync(ownerPath);
          fs.rmdirSync(lockPath);
        } else {
          // Stale dead PID lock reclaimed cleanly.
          fs.mkdirSync(lockPath);
          fs.writeFileSync(ownerPath, JSON.stringify({ pid: 2_147_483_600, nonce: `dead-${step}` }));
          const old = new Date(Date.now() - 60_000);
          fs.utimesSync(lockPath, old, old);
          state.withStateLock(
            workspaceRoot,
            (held) => {
              assert.equal(held, true);
            },
            { timeoutMs: 200, pollMs: 5, staleMs: 20 }
          );
          assert.equal(fs.existsSync(lockPath), false);
        }

        // Invariant checks after every step.
        const stateDoc = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(stateDoc.jobs.length, jobIds.length, `seed=${seed} step=${step}: lost job in state.json`);
        for (const jid of jobIds) {
          const sRow = stateDoc.jobs.find((j) => j.id === jid);
          const fRow = JSON.parse(fs.readFileSync(state.resolveJobFile(workspaceRoot, jid), "utf8"));
          if (terminalState.has(jid)) {
            assert.equal(sRow.status, terminalState.get(jid), `seed=${seed} step=${step}: state.json rolled back ${jid}`);
            assert.equal(fRow.status, terminalState.get(jid), `seed=${seed} step=${step}: jobFile rolled back ${jid}`);
          }
        }
        assert.equal(fs.readdirSync(state.resolveStateDir(workspaceRoot)).filter((f) => f.endsWith(".tmp")).length, 0);
        assert.equal(fs.readdirSync(state.resolveJobsDir(workspaceRoot)).filter((f) => f.endsWith(".tmp")).length, 0);
      }

      // Corrupt state.json fail-closed invariant: refuses overwrite and keeps job files intact.
      const beforeJob0 = fs.readFileSync(state.resolveJobFile(workspaceRoot, jobIds[0]), "utf8");
      fs.writeFileSync(stateFile, "{corrupt json", "utf8");
      assert.throws(
        () => state.updateJobRecord(workspaceRoot, jobIds[0], { id: jobIds[0], phase: "after-corrupt" }),
        /state/i
      );
      assert.equal(fs.readFileSync(stateFile, "utf8"), "{corrupt json");
      assert.equal(fs.readFileSync(state.resolveJobFile(workspaceRoot, jobIds[0]), "utf8"), beforeJob0);
    } finally {
      if (prevData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
      else process.env.CLAUDE_PLUGIN_DATA = prevData;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("PROP-06(a) 8-process stress: concurrent state/job/progress writers never corrupt JSON or lose updates (@ФТ-11, @S-13)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wave-a-p06-mp-"));
  const workspaceRoot = path.join(tmp, "ws");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const prevData = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;

  try {
    const sharedJobId = "mp-shared-job";
    state.updateJobRecord(workspaceRoot, sharedJobId, { id: sharedJobId, status: "running", phase: "init" }, { createJobFile: true });
    const jobIds = Array.from({ length: 8 }, (_, idx) => `mp-job-${idx}`);
    for (const jid of jobIds) {
      state.updateJobRecord(workspaceRoot, jid, { id: jid, status: "running", phase: "init" }, { createJobFile: true });
    }

    const stateModUrl = path.resolve("plugins/pi/scripts/lib/state.mjs");
    const jobsModUrl = path.resolve("plugins/pi/scripts/lib/jobs.mjs");
    const workerCode = `
      import { updateJobRecord, readJobFile, resolveJobFile } from ${JSON.stringify(stateModUrl)};
      import { createProgressReporter } from ${JSON.stringify(jobsModUrl)};
      const [root, idxStr, sharedId] = process.argv.slice(1);
      const idx = Number(idxStr);
      const ownId = "mp-job-" + idx;
      const ownFile = resolveJobFile(root, ownId);
      const ownLog = ownFile + ".log";
      const progress = createProgressReporter({ workspaceRoot: root, jobId: ownId, logFile: ownLog });
      for (let i = 0; i < 8; i += 1) {
        progress({ phase: "tick-" + i, usage: { totalTokens: i + 1 } });
        updateJobRecord(root, sharedId, { id: sharedId, ["worker_" + idx]: "val-" + i });
      }
      updateJobRecord(root, ownId, {
        id: ownId,
        status: "completed",
        phase: "done",
        completedAt: new Date().toISOString()
      });
      // Late progress tick must not roll back completed.
      progress({ phase: "late-after-done", usage: { totalTokens: 999 } });
      const finalRec = readJobFile(ownFile);
      if (finalRec.status !== "completed") {
        throw new Error("rolled back own job status: " + finalRec.status);
      }
    `;

    const children = jobIds.map((_, idx) =>
      spawn(process.execPath, ["--input-type=module", "-e", workerCode, workspaceRoot, String(idx), sharedJobId], {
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
    assert.deepEqual(codes, jobIds.map(() => 0), stderrs.filter(Boolean).join("\n"));

    const stateDoc = JSON.parse(fs.readFileSync(state.resolveStateFile(workspaceRoot), "utf8"));
    assert.equal(stateDoc.jobs.length, 9);
    const sharedState = stateDoc.jobs.find((j) => j.id === sharedJobId);
    const sharedFile = state.readJobFile(state.resolveJobFile(workspaceRoot, sharedJobId));
    for (let idx = 0; idx < 8; idx += 1) {
      assert.equal(sharedState[`worker_${idx}`], "val-7", `state.json lost worker_${idx}`);
      assert.equal(sharedFile[`worker_${idx}`], "val-7", `jobFile lost worker_${idx}`);
    }
    for (const jid of jobIds) {
      const sRow = stateDoc.jobs.find((j) => j.id === jid);
      const fRow = state.readJobFile(state.resolveJobFile(workspaceRoot, jid));
      assert.equal(sRow.status, "completed");
      assert.equal(fRow.status, "completed");
      assert.equal(sRow.phase, "done");
      assert.equal(fRow.phase, "done");
    }
    assert.equal(fs.readdirSync(state.resolveStateDir(workspaceRoot)).filter((f) => f.endsWith(".tmp")).length, 0);
    assert.equal(fs.readdirSync(state.resolveJobsDir(workspaceRoot)).filter((f) => f.endsWith(".tmp")).length, 0);
  } finally {
    if (prevData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = prevData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pi-companion CLI sandbox clean only removes label=pi-plugin-cc=1 and leaves legacy unlabeled nets intact ([D-09])", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wave-a-cli-clean-"));
  const binDir = path.join(tmp, "bin");
  const workspaceRoot = path.join(tmp, "ws");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const dockerLog = path.join(tmp, "docker.log");
  const fakeDocker = path.join(binDir, "docker");
  fs.writeFileSync(
    fakeDocker,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(dockerLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "ps" && args.includes("--filter")) {
  // Only labeled containers are returned when --filter label=pi-plugin-cc=1 is passed.
  const hasLabel = args.some((a) => a === "label=pi-plugin-cc=1");
  if (!hasLabel) process.exit(1);
  process.stdout.write([
    "pi-orphan-sb\\tExited (0) 2m ago\\tpi-sandbox-agent:latest\\tpi-plugin-cc=1",
    "pi-orphan-relay\\tUp 2m\\tpi-plugin-sandbox:latest\\tpi-plugin-cc=1,pi-plugin-cc-role=egress-relay,pi-plugin-cc-job=dead-job"
  ].join("\\n"));
  process.exit(0);
}
if (args[0] === "network" && args[1] === "ls") {
  const hasLabel = args.some((a) => a === "label=pi-plugin-cc=1");
  if (!hasLabel) process.exit(1);
  process.stdout.write("pi-egress-dead-job\\tpi-plugin-cc=1,pi-plugin-cc-job=dead-job\\n");
  process.exit(0);
}
if (args[0] === "inspect") {
  if (args.includes("{{json .NetworkSettings.Networks}}")) {
    process.stdout.write("{}");
  } else if (args.includes("{{json .Config.Labels}}")) {
    const labelsByName = {
      "pi-orphan-sb": { "pi-plugin-cc": "1" },
      "pi-orphan-relay": { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "dead-job" }
    };
    process.stdout.write(JSON.stringify(labelsByName[args.at(-1)] || { "pi-plugin-cc": "1" }));
  } else {
    process.stdout.write(JSON.stringify([{ Name: "/" + args.at(-1), Config: { Labels: { "pi-plugin-cc": "1" } }, NetworkSettings: { Networks: {} } }]));
  }
  process.exit(0);
}
if (args[0] === "network" && args[1] === "inspect") {
  if (args.includes("{{json .Containers}}")) {
    process.stdout.write("{}");
  } else if (args.includes("{{json .Labels}}")) {
    process.stdout.write(JSON.stringify({ "pi-plugin-cc": "1" }));
  } else {
    process.stdout.write(JSON.stringify([{ Name: args.at(-1), Labels: { "pi-plugin-cc": "1" } }]));
  }
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 }
  );

  try {
    const companion = path.resolve("plugins/pi/scripts/pi-companion.mjs");
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [companion, "sandbox", "clean", "--json"], {
        cwd: workspaceRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          CLAUDE_PLUGIN_DATA: dataDir,
          TMPDIR: tmp
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += String(d)));
      child.stderr.on("data", (d) => (stderr += String(d)));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(parsed.removed, ["pi-orphan-sb"]);
    assert.deepEqual(parsed.removedRelays, ["pi-orphan-relay"]);
    assert.deepEqual(parsed.removedNetworks, ["pi-egress-dead-job"]);

    const logged = fs.readFileSync(dockerLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    for (const cmd of logged) {
      if (cmd[0] === "ps" || (cmd[0] === "network" && cmd[1] === "ls")) {
        assert.ok(cmd.includes("label=pi-plugin-cc=1"), `docker ${cmd[0]} must filter strictly by label=pi-plugin-cc=1`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
