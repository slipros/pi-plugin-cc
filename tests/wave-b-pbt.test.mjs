import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startCredentialProxy } from "../plugins/pi/scripts/lib/credential-proxy.mjs";
import { openEgressProxy, startEgressProxy } from "../plugins/pi/scripts/lib/egress-proxy.mjs";
import { flushHookTraceBridge, prepareHookTraceBridge } from "../plugins/pi/scripts/lib/hook-trace-bridge.mjs";
import { detectEnv, emitWorkflowSpan, resolveEnvInfo } from "../plugins/pi/scripts/lib/workflow-trace.mjs";

const PBT_SEED = Number.parseInt(process.env.PBT_SEED || "42", 10) || 42;
const PBT_EXAMPLES = Math.max(100, Number.parseInt(process.env.PBT_MAX_EXAMPLES || "250", 10) || 250);

function createRng(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s >>> 16;
  };
}

function writeStats(propertyId, accepted) {
  const statsPath = process.env.PBT_STATS_JSONL;
  if (!statsPath) {
    return;
  }
  fs.mkdirSync(path.dirname(statsPath), { recursive: true });
  fs.appendFileSync(
    statsPath,
    `${JSON.stringify({ property: propertyId, accepted, discarded: 0 })}\n`,
    "utf8"
  );
}

const GOLDEN_VECTORS = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "fixtures", "detect-env-vectors.json"), "utf8")
);
const ATTR_KEYS = ["target", "path", "cwd", "repo", "workdir", "epic_dir", "other"];

function findPythonWorkflowTrace() {
  const candidate = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "gemini-config",
    "skills",
    "_shared",
    "scripts",
    "lib",
    "workflow_trace.py"
  );
  return fs.existsSync(candidate) ? candidate : null;
}

function evalPythonDetectEnv(pyPath, cases) {
  const script = [
    "import json, os, sys",
    "from unittest import mock",
    "sys.path.insert(0, sys.argv[1])",
    "import workflow_trace as wt",
    "out = []",
    "for c in json.loads(sys.stdin.read()):",
    "    tok = wt._ENV.set(c.get('traceEnv', ''))",
    "    try:",
    "        with mock.patch.dict(os.environ, c.get('env') or {}, clear=True), mock.patch('os.getcwd', return_value=c.get('cwd', '/home/u/work')):",
    "            e, exp = wt.detect_env_with_meta(",
    "                explicit=c.get('explicit', ''),",
    "                epic=c.get('epic', ''),",
    "                repo=c.get('repo', ''),",
    "                error='' if c.get('trustTextMarkers') is False else c.get('error', ''),",
    "                attrs={} if c.get('trustTextMarkers') is False else c.get('attrs'),",
    "            )",
    "            out.append([e, bool(exp)])",
    "    finally:",
    "        wt._ENV.reset(tok)",
    "print(json.dumps(out))"
  ].join("\n");
  const raw = execFileSync("python3", ["-B", "-c", script, path.dirname(pyPath)], {
    input: JSON.stringify(cases),
    encoding: "utf8"
  });
  return JSON.parse(raw);
}

test("PROP-B06 (@ФТ-6): detectEnv/resolveEnvInfo matches Python workflow_trace.py across golden vectors and seeded PBT", () => {
  const pyPath = findPythonWorkflowTrace();
  const next = createRng(PBT_SEED);
  const pick = (arr) => arr[next() % arr.length];

  const explicits = ["", "   ", "test", "prod", "TEST", "PROD", "staging", "dev"];
  const traceEnvs = ["", "  ", "test", "prod", "staging"];
  const wfEnvs = ["", "test", "prod", "dev", "invalid"];
  const repos = ["", "/home/u/work/app", "/tmp", "/tmp-prod/app", "/tmp/work/r", "/var/folders/a/b", "/private/tmp/z", "/home/u/tmp/r"];
  const epics = ["", "  ", "PRO-10", "MY-DRILL-01", "DRILL-01", "demo", "wave13-drill", "epic_demo", "test-epic"];
  const errors = ["", "ok", "failed at /tmp/tmp.xyz", "blocked /tmp/pytest-of-u/x", "failed at /tmp/wave12-drill/x"];
  const cwds = ["", "/home/u/work", "/tmp", "/tmp-prod/runner", "/tmp/runner", "/var/folders/a/b/T/r", "/private/tmp/r"];
  const flags = [{}, { NODE_TEST_CONTEXT: "child" }, { PYTEST_CURRENT_TEST: "x" }, { UNITTEST_RUNNING: "1" }];
  const trustModes = [true, false];

  const pbtCases = [];
  for (let i = 0; i < PBT_EXAMPLES; i += 1) {
    const explicit = pick(explicits);
    const traceEnv = pick(traceEnvs);
    const wfEnv = pick(wfEnvs);
    const repo = pick(repos);
    const epic = pick(epics);
    const error = pick(errors);
    const cwd = pick(cwds);
    const trustTextMarkers = pick(trustModes);
    const env = { ...pick(flags), ...(wfEnv ? { WORKFLOW_TRACE_ENV: wfEnv } : {}) };
    const attrKey = pick(ATTR_KEYS);
    const attrs = next() % 2 === 0 ? { [attrKey]: pick(errors) } : {};
    pbtCases.push({ explicit, traceEnv, wfEnv, repo, epic, error, attrs, cwd, trustTextMarkers, env });
  }

  let pyGolden = null;
  let pyPbt = null;
  if (pyPath) {
    const goldenQueries = GOLDEN_VECTORS.cases.map((c) => ({ ...c, trustTextMarkers: true }));
    const untrustedIndices = [];
    for (const [idx, c] of GOLDEN_VECTORS.cases.entries()) {
      if (c.expectedUntrusted) {
        untrustedIndices.push(idx);
        goldenQueries.push({ ...c, trustTextMarkers: false });
      }
    }
    const allPy = evalPythonDetectEnv(pyPath, [...goldenQueries, ...pbtCases]);
    pyGolden = allPy.slice(0, GOLDEN_VECTORS.cases.length);
    const pyUntrusted = allPy.slice(GOLDEN_VECTORS.cases.length, goldenQueries.length);
    untrustedIndices.forEach((idx, pos) => {
      assert.deepEqual(
        GOLDEN_VECTORS.cases[idx].expectedUntrusted,
        pyUntrusted[pos],
        `golden fixture drift (untrusted) for ${GOLDEN_VECTORS.cases[idx].id}`
      );
    });
    pyPbt = allPy.slice(goldenQueries.length);
  }

  let accepted = 0;
  try {
    for (const [idx, c] of GOLDEN_VECTORS.cases.entries()) {
      if (pyGolden) {
        assert.deepEqual(c.expected, pyGolden[idx], `golden fixture drift for ${c.id}`);
      }
      const vec = { env: {}, ...c };
      const info = resolveEnvInfo(vec);
      assert.deepEqual([info.env, info.envExplicit], c.expected, `golden ${c.id} resolveEnvInfo mismatch`);
      assert.equal(detectEnv(vec), c.expected[0], `golden ${c.id} detectEnv mismatch`);
      if (c.expectedUntrusted) {
        const untrustedInfo = resolveEnvInfo({ ...vec, trustTextMarkers: false });
        assert.deepEqual(
          [untrustedInfo.env, untrustedInfo.envExplicit],
          c.expectedUntrusted,
          `golden ${c.id} trustTextMarkers=false mismatch`
        );
      }
    }

    for (const [i, c] of pbtCases.entries()) {
      const info = resolveEnvInfo(c);
      const ce = JSON.stringify({
        explicit: c.explicit,
        traceEnv: c.traceEnv,
        wfEnv: c.wfEnv,
        repo: c.repo,
        epic: c.epic,
        error: c.error,
        attrs: c.attrs,
        cwd: c.cwd,
        flags: Object.keys(c.env),
        trustTextMarkers: c.trustTextMarkers
      });
      assert.equal(detectEnv(c), info.env);

      if (pyPbt) {
        assert.deepEqual(
          [info.env, info.envExplicit],
          pyPbt[i],
          `PROP-B06 seed=${PBT_SEED} iter=${i}: Python parity mismatch (input=${ce}, got=${JSON.stringify(info)}, py=${JSON.stringify(pyPbt[i])})`
        );
      } else {
        // Standalone fallback (without sibling gemini-config): verify structural invariants alongside Python golden vectors.
        const baseline = resolveEnvInfo({ ...c, error: "", attrs: {}, trustTextMarkers: true });
        if (!c.trustTextMarkers) {
          assert.deepEqual(info, baseline, `PROP-B06 seed=${PBT_SEED} iter=${i}: untrusted markers must match clean input`);
        }
        const firstValid = [c.explicit, c.traceEnv, c.wfEnv]
          .map((v) => v.trim().toLowerCase())
          .find((v) => v === "test" || v === "prod");
        assert.equal(info.envExplicit, Boolean(firstValid), `PROP-B06 seed=${PBT_SEED} iter=${i}: envExplicit mismatch`);
        if (firstValid) {
          assert.equal(info.env, firstValid, `PROP-B06 seed=${PBT_SEED} iter=${i}: explicit override must win`);
        }
      }
      accepted += 1;
    }
  } finally {
    writeStats("PROP-B06", accepted);
  }
});

test("PROP-B06: emitWorkflowSpan enforces repo<=240, error<=200, and <=3800 byte UTF-8 cap without mutating process.env", () => {
  const next = createRng(PBT_SEED ^ 0x517cc1b7);
  const pick = (arr) => arr[next() % arr.length];
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-waveb-pbt-span-"));
  const unusedGlobalDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-waveb-pbt-span-global-"));
  const prevTrace = process.env.WORKFLOW_TRACE;
  const prevDir = process.env.WORKFLOW_TRACE_DIR;
  process.env.WORKFLOW_TRACE = "0";
  process.env.WORKFLOW_TRACE_DIR = unusedGlobalDir;

  try {
    let secretBoundaryChecked = 0;
    for (let i = 0; i < 50; i += 1) {
      const repoPrefix = pick(["/tmp/", "/home/u/work/"]);
      const repoLen = 40 + (next() % 260);
      const repo = repoPrefix + "r".repeat(repoLen);
      const errLen = 20 + (next() % 260);
      const hasSecret = next() % 2 === 0;
      const error = "e".repeat(errLen) + (hasSecret ? " sk-secret-token-1234567890abcdef" : "");
      const wfEnv = pick(["test", "prod"]);
      const bigAttrs = next() % 3 === 0 ? { blob: "данные_🚀\"".repeat(300), count: i } : { count: i };

      const rec = emitWorkflowSpan({
        component: "pi_run",
        op: `pbt_${i}`,
        repo,
        error,
        attrs: bigAttrs,
        env: {
          WORKFLOW_TRACE: "1",
          WORKFLOW_TRACE_DIR: traceDir,
          WORKFLOW_TRACE_ID: `pbt-span-${i}`,
          WORKFLOW_TRACE_ENV: wfEnv
        }
      });
      assert.ok(rec, `iter=${i}: span must be emitted when local env has WORKFLOW_TRACE=1`);
      assert.equal(rec.env, wfEnv);
      assert.equal(rec.env_explicit, true);
      assert.equal(rec.repo.length, Math.min(repo.length, 240), `iter=${i}: repo must preserve up to 240 chars`);
      assert.ok(rec.error.length <= 200, `iter=${i}: error length ${rec.error.length} > 200`);
      assert.equal(rec.error.includes("sk-"), false, `iter=${i}: secret prefix must not leak`);
      const maxErrLenForMarker = rec.attrs?._truncated ? 110 : 190;
      if (hasSecret && errLen <= maxErrLenForMarker) {
        assert.ok(rec.error.includes("<redacted"), `iter=${i}: secret must be redacted before slice/clip`);
        secretBoundaryChecked += 1;
      }
    }
    assert.ok(secretBoundaryChecked > 0, "PBT must exercise secret redaction before truncation");

    assert.equal(fs.readdirSync(unusedGlobalDir).length, 0, "global WORKFLOW_TRACE_DIR must stay empty");
    assert.equal(process.env.WORKFLOW_TRACE, "0");
    assert.equal(process.env.WORKFLOW_TRACE_DIR, unusedGlobalDir);

    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const lines = fs.readFileSync(path.join(traceDir, files[0]), "utf8").split("\n").filter(Boolean);
    assert.equal(lines.length, 50);
    for (const [idx, line] of lines.entries()) {
      const bytes = Buffer.byteLength(`${line}\n`, "utf8");
      assert.ok(bytes <= 3800, `line #${idx} exceeded 3800 UTF-8 bytes (${bytes})`);
      assert.doesNotThrow(() => JSON.parse(line), `line #${idx} must be valid JSON`);
    }
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    if (prevDir === undefined) delete process.env.WORKFLOW_TRACE_DIR;
    else process.env.WORKFLOW_TRACE_DIR = prevDir;
    fs.rmSync(traceDir, { recursive: true, force: true });
    fs.rmSync(unusedGlobalDir, { recursive: true, force: true });
  }
});

test("PROP-B06: hook-trace-bridge preserves full cwd and isolates untrusted error/attrs markers without mutating process.env", () => {
  const next = createRng(PBT_SEED ^ 0x9e3779b9);
  const pick = (arr) => arr[next() % arr.length];
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-waveb-pbt-htb-"));
  const unusedGlobalDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-waveb-pbt-htb-global-"));
  const prevTrace = process.env.WORKFLOW_TRACE;
  const prevDir = process.env.WORKFLOW_TRACE_DIR;
  process.env.WORKFLOW_TRACE = "0";
  process.env.WORKFLOW_TRACE_DIR = unusedGlobalDir;

  const cwds = [
    "/home/u/work/prod-app",
    "/tmp-prod/app",
    "/tmp/my-repo",
    "/var/folders/ab/cd/T/my-repo",
    "/private/tmp/my-repo"
  ];
  const tmpCwds = new Set(["/tmp/my-repo", "/var/folders/ab/cd/T/my-repo", "/private/tmp/my-repo"]);
  const validExplicitSet = new Set(["prod", "test"]);
  const spoofErrors = ["", "blocked /tmp/tmp.spoof", "blocked /tmp/pytest-of-u/x"];
  const pyPath = findPythonWorkflowTrace();

  try {
    const cases = [];
    for (let i = 0; i < 60; i += 1) {
      const cwd = pick(cwds);
      const explicitEnv = pick(["", "", "prod", "test", "staging", "dev"]);
      const explicitRepo = next() % 5 === 0 ? "/home/u/work/explicit-repo" : "";
      const expectedRepo = explicitRepo || cwd;
      cases.push({
        cwd,
        explicitEnv,
        explicitRepo,
        expectedRepo,
        spoofError: pick(spoofErrors),
        spoofAttrPath: pick(spoofErrors)
      });
    }
    const pyExpected = pyPath
      ? evalPythonDetectEnv(
          pyPath,
          cases.map((c) => ({
            repo: c.expectedRepo,
            cwd: process.cwd(),
            env: c.explicitEnv ? { WORKFLOW_TRACE_ENV: c.explicitEnv } : {}
          }))
        )
      : null;

    for (const [i, c] of cases.entries()) {
      const env = {
        WORKFLOW_TRACE: "1",
        WORKFLOW_TRACE_DIR: traceDir,
        WORKFLOW_TRACE_ID: `pbt-htb-${i}`,
        ...(c.explicitEnv ? { WORKFLOW_TRACE_ENV: c.explicitEnv } : {}),
        ...(c.explicitRepo ? { WORKFLOW_TRACE_REPO: c.explicitRepo } : {})
      };
      const bridge = prepareHookTraceBridge({ jobId: `j-${i}`, env });
      assert.ok(bridge?.hostFile);
      fs.writeFileSync(
        bridge.hostFile,
        `${JSON.stringify({
          component: "hook.protect-secrets",
          op: "deny",
          status: "blocked",
          trace_id: "spoofed-container-trace",
          env: "test",
          error: c.spoofError,
          attrs: { path: c.spoofAttrPath, cwd: "/tmp/tmp.spoof-attr" }
        })}\n`,
        "utf8"
      );
      const ingested = flushHookTraceBridge(bridge, { jobId: `j-${i}`, cwd: c.cwd, env });
      assert.equal(ingested, 1);

      const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
      const lines = fs.readFileSync(path.join(traceDir, files[0]), "utf8").trim().split("\n");
      const rec = JSON.parse(lines.at(-1));
      assert.equal(rec.repo, c.expectedRepo, `iter=${i}: full repo/cwd must be preserved`);
      assert.equal(rec.trace_id, `pbt-htb-${i}`);
      const validExplicitEnv = validExplicitSet.has(c.explicitEnv) ? c.explicitEnv : "";
      const [expectedEnv, expectedExplicit] = pyExpected
        ? pyExpected[i]
        : [validExplicitEnv || (tmpCwds.has(c.expectedRepo) ? "test" : "prod"), Boolean(validExplicitEnv)];
      assert.equal(rec.env, expectedEnv, `iter=${i}: untrusted container markers must not alter host env`);
      assert.equal(rec.env_explicit, expectedExplicit);
    }
    assert.equal(fs.readdirSync(unusedGlobalDir).length, 0, "global WORKFLOW_TRACE_DIR must remain untouched");
    assert.equal(process.env.WORKFLOW_TRACE, "0", "process.env must remain untouched");
    assert.equal(process.env.WORKFLOW_TRACE_DIR, unusedGlobalDir);
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    if (prevDir === undefined) delete process.env.WORKFLOW_TRACE_DIR;
    else process.env.WORKFLOW_TRACE_DIR = prevDir;
    fs.rmSync(traceDir, { recursive: true, force: true });
    fs.rmSync(unusedGlobalDir, { recursive: true, force: true });
  }
});

test("PROP-B06: proxy callers forward explicit env without mutating process.env", async () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-waveb-pbt-proxy-"));
  const unusedGlobalDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-waveb-pbt-proxy-global-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-waveb-pbt-home-"));
  const prevTrace = process.env.WORKFLOW_TRACE;
  const prevDir = process.env.WORKFLOW_TRACE_DIR;
  process.env.WORKFLOW_TRACE = "0";
  process.env.WORKFLOW_TRACE_DIR = unusedGlobalDir;

  const upstream = http.createServer((_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unavailable" }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  let credProxy = null;
  let egressProxy = null;
  let openProxy = null;

  try {
    const agentDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "pbt-provider": { baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, api: "openai-completions" }
        }
      })
    );

    const env = {
      WORKFLOW_TRACE: "1",
      WORKFLOW_TRACE_DIR: traceDir,
      WORKFLOW_TRACE_ID: "pbt-proxy-tid",
      WORKFLOW_TRACE_ENV: "test"
    };

    credProxy = await startCredentialProxy({
      homeDir,
      provider: "pbt-provider",
      model: "pbt-provider/m",
      authEntry: { key: "sk-pbt-fake-key-1234567890" },
      jobId: "pbt-cred",
      env
    });
    await new Promise((resolve, reject) => {
      const port = Number(new URL(credProxy.url).port);
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/v1/chat/completions",
          headers: { authorization: `Bearer ${credProxy.token}`, "content-type": "application/json" }
        },
        (res) => {
          res.resume();
          res.on("end", resolve);
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify({ model: "m", messages: [] }));
    });

    egressProxy = await startEgressProxy({ allow: [], jobId: "pbt-eg", env });
    await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: egressProxy.port, method: "GET", path: "http://blocked.example/" },
        (res) => {
          res.resume();
          res.on("end", resolve);
        }
      );
      req.on("error", reject);
      req.end();
    });

    const fakeDocker = ({ failNetworkRm = false } = {}) => {
      const networks = new Set();
      return (_cmd, args) => {
        if (args[0] === "network" && args[1] === "create") {
          networks.add(args.at(-1));
          return { status: 0, stdout: `${args.at(-1)}\n`, stderr: "" };
        }
        if (args[0] === "network" && args[1] === "inspect") {
          const name = args.at(-1);
          if (!networks.has(name)) return { status: 1, stdout: "", stderr: "not found" };
          if (args.includes("{{.Internal}}")) return { status: 0, stdout: "true\n", stderr: "" };
          return { status: 0, stdout: "{}\n", stderr: "" };
        }
        if (args[0] === "network" && args[1] === "rm") {
          if (failNetworkRm) return { status: 1, stdout: "", stderr: "busy" };
          networks.delete(args[2]);
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "create") return { status: 0, stdout: "relay\n", stderr: "" };
        if (args[0] === "start" || args[0] === "exec" || args[0] === "rm" || args[0] === "network") {
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "inspect" && args.includes("{{.State.Running}}")) return { status: 0, stdout: "true\n", stderr: "" };
        return { status: 0, stdout: "{}\n", stderr: "" };
      };
    };
    openProxy = await openEgressProxy(
      { mode: "docker", egress: { enabled: true, allow: ["allowed.example"] } },
      null,
      { jobId: "pbt-open", runDocker: fakeDocker({ failNetworkRm: true }), env }
    );
    await openProxy.close();
    openProxy = null;

    assert.equal(fs.readdirSync(unusedGlobalDir).length, 0, "proxies must not write to global WORKFLOW_TRACE_DIR");
    assert.equal(process.env.WORKFLOW_TRACE, "0", "process.env must not be mutated");
    assert.equal(process.env.WORKFLOW_TRACE_DIR, unusedGlobalDir);

    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const spans = fs
      .readFileSync(path.join(traceDir, files[0]), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(spans.some((s) => s.component === "credential_proxy" && s.trace_id === "pbt-proxy-tid" && s.env === "test"));
    assert.ok(spans.some((s) => s.component === "egress_proxy" && s.op === "block" && s.trace_id === "pbt-proxy-tid" && s.env === "test"));
    assert.ok(spans.some((s) => s.component === "egress_proxy" && s.op === "summary" && s.trace_id === "pbt-proxy-tid" && s.env === "test"));
    assert.ok(spans.some((s) => s.component === "egress_proxy" && s.op === "cleanup_network_failed" && s.trace_id === "pbt-proxy-tid" && s.env === "test"));
  } finally {
    await openProxy?.close().catch(() => {});
    await egressProxy?.close().catch(() => {});
    await credProxy?.close().catch(() => {});
    await new Promise((resolve) => upstream.close(resolve));
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    if (prevDir === undefined) delete process.env.WORKFLOW_TRACE_DIR;
    else process.env.WORKFLOW_TRACE_DIR = prevDir;
    fs.rmSync(traceDir, { recursive: true, force: true });
    fs.rmSync(unusedGlobalDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
