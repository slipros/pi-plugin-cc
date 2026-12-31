import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startCredentialProxy } from "../plugins/pi/scripts/lib/credential-proxy.mjs";
import { openEgressProxy, startEgressProxy } from "../plugins/pi/scripts/lib/egress-proxy.mjs";
import {
  classifyErrorKind,
  classifyFirstError,
  detectEnv,
  emitWorkflowSpan,
  isEnabled,
  resolveEnvInfo,
  resolveTraceContext
} from "../plugins/pi/scripts/lib/workflow-trace.mjs";

test("emitWorkflowSpan writes v1 JSONL record compatible with agent-trace workflows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-test-"));
  try {
    const env = { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, WORKFLOW_TRACE_ID: "wf-abc123" };
    const rec = emitWorkflowSpan({
      component: "egress_proxy",
      op: "block",
      status: "blocked",
      durationMs: 12.7,
      error: "not in egress allowlist",
      attrs: { host: "evil.example", port: 443 },
      env
    });
    assert.ok(rec);
    assert.equal(rec.v, 1);
    assert.equal(rec.trace_id, "wf-abc123");
    assert.equal(rec.component, "egress_proxy");
    assert.equal(rec.duration_ms, 13);

    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^\d{4}-\d{2}\.jsonl$/);
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8").trim());
    assert.deepEqual(parsed, rec);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("emitWorkflowSpan is a no-op when WORKFLOW_TRACE is disabled (0, false, off, no)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-off-"));
  try {
    for (const disabled of ["0", "false", "FALSE", " off ", "No", "NO", " false ", 0, false]) {
      assert.equal(isEnabled({ WORKFLOW_TRACE: disabled }), false);
      const rec = emitWorkflowSpan({
        component: "git_proxy",
        op: "summary",
        env: { WORKFLOW_TRACE: disabled, WORKFLOW_TRACE_DIR: dir }
      });
      assert.equal(rec, null, `expected null when WORKFLOW_TRACE=${String(disabled)}`);
    }
    assert.equal(fs.readdirSync(dir).length, 0);

    // Non-disabled values (e.g. "1", "true", "", whitespace, nullish, unconvertible) continue emitting
    for (const active of ["1", "true", "", "   ", undefined, null, Object.create(null)]) {
      assert.equal(isEnabled({ WORKFLOW_TRACE: active }), true);
    }
    assert.equal(isEnabled(null), true);
    for (const active of ["true", "", "   "]) {
      const enabled = emitWorkflowSpan({
        component: "git_proxy",
        op: "summary",
        env: { WORKFLOW_TRACE: active, WORKFLOW_TRACE_DIR: dir, WORKFLOW_TRACE_ENV: "test" }
      });
      assert.ok(enabled);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("emitWorkflowSpan ignores whitespace-only epic/repo/taskId without shadowing env fallbacks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-blank-"));
  try {
    const rec = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      epic: "   ",
      repo: "   ",
      taskId: Object.create(null),
      env: {
        WORKFLOW_TRACE: "1",
        WORKFLOW_TRACE_DIR: dir,
        WORKFLOW_TRACE_EPIC: "PRO-42",
        WORKFLOW_TRACE_REPO: "/tmp/fallback-repo",
        WORKFLOW_TRACE_TASK_ID: "task-42"
      }
    });
    assert.ok(rec);
    assert.equal(rec.epic, "PRO-42");
    assert.equal(rec.repo, "/tmp/fallback-repo");
    assert.equal(rec.task_id, "task-42");
    assert.equal(rec.env, "test");
    assert.equal(rec.env_explicit, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("emitWorkflowSpan drops test spans when WORKFLOW_TRACE_DIR is unset or default prod dir", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-home-"));
  const defaultDir = path.join(fakeHome, ".gemini", "state", "workflow-traces");
  const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-cwd-"));
  const origHome = process.env.HOME;
  const origTmpDir = process.env.TMPDIR;
  const origCwd = process.cwd();
  process.env.HOME = fakeHome;
  try {
    const cases = [
      { label: "WORKFLOW_TRACE_ENV=test", env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_ENV: "test" } },
      { label: "NODE_ENV=test", env: { WORKFLOW_TRACE: "1", NODE_ENV: "test" } },
      { label: "repo in /tmp", repo: "/tmp/demo-repo", env: { WORKFLOW_TRACE: "1" } },
      { label: "repo in pytest-of-", repo: "/home/u/pytest-of-u/pytest-0/r", env: { WORKFLOW_TRACE: "1" } },
      { label: "attrs.cwd in /tmp", attrs: { cwd: "/tmp/work" }, env: { WORKFLOW_TRACE: "1" } },
      { label: "attrs.epic_dir in /tmp", attrs: { epic_dir: "/tmp/epic-a" }, env: { WORKFLOW_TRACE: "1" } },
      { label: "attrs.epic_root in /tmp", attrs: { epic_root: "/tmp/epic-b" }, env: { WORKFLOW_TRACE: "1" } },
      { label: "epic DRILL-*", epic: "DRILL-99", env: { WORKFLOW_TRACE: "1" } },
      { label: "epic test-epic", epic: "test-epic", env: { WORKFLOW_TRACE: "1" } },
      {
        label: "explicit default prod dir",
        env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_ENV: "test", WORKFLOW_TRACE_DIR: defaultDir }
      },
      {
        label: "tilde default prod dir",
        env: { WORKFLOW_TRACE: "1", NODE_ENV: "test", WORKFLOW_TRACE_DIR: "~/.gemini/state/workflow-traces" }
      }
    ];
    for (const c of cases) {
      const rec = emitWorkflowSpan({
        component: "pi_run",
        op: "run",
        repo: c.repo ?? "",
        epic: c.epic ?? "",
        attrs: c.attrs ?? {},
        env: c.env
      });
      assert.equal(rec, null, `${c.label} must be dropped`);
    }

    process.env.TMPDIR = "/custom-ephemeral-tmp";
    const tmpDirRec = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      attrs: { epic_root: "/custom-ephemeral-tmp/epic-x" },
      env: { WORKFLOW_TRACE: "1" }
    });
    assert.equal(tmpDirRec, null, "os.tmpdir() path in attrs.epic_root must be dropped");

    process.chdir(tmpCwd);
    const cwdRec = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      env: { WORKFLOW_TRACE: "1" }
    });
    assert.equal(cwdRec, null, "test cwd without WORKFLOW_TRACE_DIR must be dropped");
    assert.equal(fs.existsSync(defaultDir), false, "default prod dir must not be created");
  } finally {
    process.chdir(origCwd);
    if (origTmpDir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = origTmpDir;
    }
    if (origHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = origHome;
    }
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

test("emitWorkflowSpan falls back session_id to PI_JOB_ID with proper priority", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-sid-"));
  try {
    const r1 = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, PI_JOB_ID: "job-42" }
    });
    assert.equal(r1.session_id, "pi:job-42");
    assert.equal(r1.run_id, "pi:job-42");

    const r2 = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, PI_JOB_ID: "pi:already" }
    });
    assert.equal(r2.session_id, "pi:already");

    const r3 = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      env: {
        WORKFLOW_TRACE: "1",
        WORKFLOW_TRACE_DIR: dir,
        ANTIGRAVITY_CONVERSATION_ID: "conv-1",
        PI_JOB_ID: "job-42"
      }
    });
    assert.equal(r3.session_id, "agy:conv-1");

    const r4 = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      env: {
        WORKFLOW_TRACE: "1",
        WORKFLOW_TRACE_DIR: dir,
        WORKFLOW_SESSION_ID: "wf-sess",
        ANTIGRAVITY_CONVERSATION_ID: "conv-1",
        PI_JOB_ID: "job-42"
      }
    });
    assert.equal(r4.session_id, "wf-sess");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("emitWorkflowSpan enforces 0700/0600 modes, rejects symlinks, and caps line length <= 3800 bytes keeping env", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-sec-"));
  const dir = path.join(base, "traces");
  const symDir = path.join(base, "sym-traces");
  const targetFile = path.join(base, "victim.jsonl");
  const month = new Date().toISOString().slice(0, 7);
  try {
    const env = { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, WORKFLOW_TRACE_ENV: "test" };
    const bigAttrs = { keep_count: 7, note: "я".repeat(200) };
    for (let i = 0; i < 30; i += 1) {
      bigAttrs[`extra_${i}`] = "ж".repeat(200);
    }
    const rec = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      epic: "я".repeat(120),
      repo: "ф".repeat(120),
      error: "ошибка ".repeat(100),
      attrs: bigAttrs,
      env
    });
    assert.ok(rec);
    assert.equal(rec.env, "test");
    assert.equal(rec.attrs._truncated, true);

    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const outFile = path.join(dir, `${month}.jsonl`);
    assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);
    const line = fs.readFileSync(outFile, "utf8");
    assert.ok(Buffer.byteLength(line, "utf8") <= 3800, `line byte length ${Buffer.byteLength(line, "utf8")} > 3800`);
    assert.equal(JSON.parse(line.trim()).env, "test");

    // Symlinked trace directory must be refused
    fs.symlinkSync(dir, symDir);
    assert.equal(
      emitWorkflowSpan({ component: "pi_run", op: "run", env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: symDir } }),
      null
    );

    // Symlinked JSONL file must be refused via O_NOFOLLOW
    const symOutDir = path.join(base, "sym-file-dir");
    fs.mkdirSync(symOutDir, { mode: 0o700 });
    fs.writeFileSync(targetFile, "", "utf8");
    fs.symlinkSync(targetFile, path.join(symOutDir, `${month}.jsonl`));
    assert.equal(
      emitWorkflowSpan({ component: "pi_run", op: "run", env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: symOutDir } }),
      null
    );
    assert.equal(fs.readFileSync(targetFile, "utf8"), "");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("emitWorkflowSpan redacts sensitive attr keys and token/URL patterns in attrs and error", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-attr-redact-"));
  const tok = (...parts) => parts.join("");
  const skTok = tok("sk", "-proj-", "0123456789abcdef0123456789");
  const aizaTok = tok("AI", "za", "SyDummyKeyValue1234567890abcd");
  const yaTok = tok("ya", "29.", "0123456789");
  try {
    const rec = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      status: "error",
      error: `fail url=https://api.example.com/v1?key=plainsecret&auth=errAuth&ok=1 oauth=${yaTok}`,
      attrs: {
        api_key: "top-secret-value",
        token: 0,
        secret: true,
        password: { nested: "pw" },
        empty_token: "",
        null_token: null,
        false_token: false,
        input_tokens: 1200,
        output_tokens: 340,
        detail: `Bearer abcdef1234567890 ${skTok} ${aizaTok} ${yaTok}`,
        url: "https://svc.example.com/p?key=urlsecret123&auth=authsecret123&api_key=aksecret456&safe=ok",
        nested: { credential: "cred-value", safe: "hello" }
      },
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, WORKFLOW_TRACE_ENV: "test" }
    });
    assert.ok(rec);
    const serialized = JSON.stringify(rec);
    for (const secret of [skTok, aizaTok, yaTok, "top-secret-value", "plainsecret", "errAuth", "urlsecret123", "authsecret123", "aksecret456", "cred-value", "abcdef1234567890"]) {
      assert.equal(serialized.includes(secret), false, `leaked secret fragment: ${secret}`);
    }
    assert.equal(rec.attrs.api_key, "<redacted>");
    assert.equal(rec.attrs.token, "<redacted>");
    assert.equal(rec.attrs.secret, "<redacted>");
    assert.equal(rec.attrs.password, "<redacted>");
    assert.equal(rec.attrs.empty_token, "");
    assert.equal(rec.attrs.null_token, null);
    assert.equal(rec.attrs.false_token, false);
    assert.equal(rec.attrs.input_tokens, 1200);
    assert.equal(rec.attrs.output_tokens, 340);
    assert.equal(rec.attrs.nested.credential, "<redacted>");
    assert.equal(rec.attrs.nested.safe, "hello");
    assert.match(rec.attrs.url, /\?key=<redacted>&auth=<redacted>&api_key=<redacted>&safe=ok/);
    assert.match(rec.error, /\?key=<redacted>&auth=<redacted>&ok=1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveTraceContext prefers WORKFLOW_TRACE_ID over jobId", () => {
  assert.equal(resolveTraceContext("job-1", { WORKFLOW_TRACE_ID: "wf-9" }).traceId, "wf-9");
  assert.equal(resolveTraceContext("job-1", {}).traceId, "job-1");
});

test("classifyErrorKind normalizes HTTP statuses and error messages into compact enums", () => {
  assert.equal(classifyErrorKind({ status: 429 }), "rate_limit_429");
  assert.equal(classifyErrorKind({ status: 503 }), "upstream_503");
  assert.equal(classifyErrorKind({ status: 502 }), "upstream_5xx");
  assert.equal(classifyErrorKind({ status: 403 }), "forbidden_403");
  assert.equal(classifyErrorKind({ status: 200 }), "ok");
  assert.equal(classifyErrorKind({ error: "Request timed out (UND_ERR_CONNECT_TIMEOUT)" }), "connect_timeout");
  assert.equal(classifyErrorKind({ error: "503: Account authentication is unavailable" }), "upstream_503");
  assert.equal(classifyErrorKind({ error: "Blocked by egress proxy: not in egress allowlist" }), "egress_blocked");
  assert.equal(classifyErrorKind({ error: "docker: Error response from daemon: failed to create task" }), "docker_error");
  assert.equal(classifyErrorKind({ error: "something else" }), "agent_error");
});

test("emitWorkflowSpan redacts secrets before truncating error text and handles invalid env", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-redact-"));
  try {
    const rec = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      status: "error",
      error: "Authorization: Bearer sk-secret-token-1234567890 failed",
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir }
    });
    assert.ok(rec);
    assert.equal(rec.error.includes("sk-"), false);
    assert.ok(rec.error.includes("<redacted"));
    // Passing an object with broken toString as model must never throw.
    assert.doesNotThrow(() =>
      emitWorkflowSpan({
        component: "pi_run",
        op: "run",
        model: Object.create(null),
        env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir }
      })
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyErrorKind handles edge cases, word boundaries, and priority; classifyFirstError skips generic messages", () => {
  assert.equal(classifyErrorKind(null), "ok");
  assert.equal(classifyErrorKind({ status: Number.NaN }), "ok");
  assert.equal(classifyErrorKind({ error: "   " }), "ok");
  assert.equal(classifyErrorKind({ error: "connect ECONNREFUSED 127.0.0.1:50321" }), "agent_error");
  assert.equal(classifyErrorKind({ error: "failed after 1429ms" }), "agent_error");
  assert.equal(classifyErrorKind({ error: "503 upstream timeout" }), "upstream_503");
  assert.equal(classifyErrorKind({ error: "docker: create timeout" }), "docker_error");
  assert.equal(classifyErrorKind({ error: "upstream timed out" }), "upstream_timeout");
  assert.equal(classifyFirstError(["pi produced no assistant output.", "503: Account authentication is unavailable"]), "upstream_503");
  assert.equal(classifyFirstError([], "agent_error"), "agent_error");
});

function readSpans(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  const spans = [];
  for (const file of files) {
    const content = fs.readFileSync(path.join(dir, file), "utf8");
    for (const line of content.split("\n")) {
      if (line.trim()) {
        spans.push(JSON.parse(line));
      }
    }
  }
  return spans;
}

function makeFakeDocker({ failNetworkRm = false, failRelayStart = false } = {}) {
  const networks = new Map();
  const containers = new Map();
  return (_cmd, args) => {
    if (args[0] === "network" && args[1] === "create") {
      const name = args.at(-1);
      networks.set(name, { internal: args.includes("--internal") });
      return { status: 0, stdout: `${name}\n`, stderr: "" };
    }
    if (args[0] === "network" && args[1] === "inspect") {
      const name = args.at(-1);
      const net = networks.get(name);
      if (!net) return { status: 1, stdout: "", stderr: "not found" };
      if (args.includes("{{.Internal}}")) return { status: 0, stdout: `${net.internal}\n`, stderr: "" };
      if (args.includes("{{json .Labels}}")) return { status: 0, stdout: "{}\n", stderr: "" };
      if (args.includes("{{json .Containers}}")) return { status: 0, stdout: "{}\n", stderr: "" };
      return { status: 0, stdout: "{}\n", stderr: "" };
    }
    if (args[0] === "network" && args[1] === "rm") {
      if (failNetworkRm) {
        return { status: 1, stdout: "", stderr: "active endpoints" };
      }
      networks.delete(args[2]);
      return { status: 0, stdout: `${args[2]}\n`, stderr: "" };
    }
    if (args[0] === "network" && args[1] === "connect") {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "create") {
      const name = args[args.indexOf("--name") + 1];
      containers.set(name, { name, running: false });
      return { status: 0, stdout: `${name}\n`, stderr: "" };
    }
    if (args[0] === "start") {
      if (failRelayStart) {
        return { status: 1, stdout: "", stderr: "relay failed to start" };
      }
      const c = containers.get(args[1]);
      if (c) c.running = true;
      return { status: 0, stdout: `${args[1]}\n`, stderr: "" };
    }
    if (args[0] === "exec") {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "inspect") {
      const c = containers.get(args.at(-1));
      if (!c) return { status: 1, stdout: "", stderr: "not found" };
      if (args.includes("{{.State.Running}}")) return { status: 0, stdout: `${c.running}\n`, stderr: "" };
      return { status: 0, stdout: "{}\n", stderr: "" };
    }
    if (args[0] === "rm") {
      containers.delete(args.at(-1));
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` };
  };
}

function sendHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

function workflowEnvSnapshot() {
  const snap = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("WORKFLOW_") || k === "NODE_TEST_CONTEXT" || k === "PYTEST_CURRENT_TEST" || k === "UNITTEST_RUNNING") {
      snap[k] = v;
    }
  }
  return snap;
}

test("detectEnv and resolveEnvInfo match BDD-telemetry-outcome priority table and Python parity", () => {
  const cases = [
    // BDD table rows
    { explicit: "prod", repo: "/tmp/test-repo", epic: "DRILL-01", env: { NODE_TEST_CONTEXT: "child", PYTEST_CURRENT_TEST: "t.py::x", UNITTEST_RUNNING: "1" }, cwd: "/tmp/run", expected: "prod", explicitFlag: true },
    { explicit: "test", repo: "/home/u/work/app", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: true },
    { explicit: "", repo: "/tmp/pytest-repo", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "DRILL-99", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: { WORKFLOW_TRACE_ENV: "test" }, cwd: "/home/u/work", expected: "test", explicitFlag: true },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: { WORKFLOW_TRACE_ENV: "prod" }, cwd: "/tmp/run", expected: "prod", explicitFlag: true },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    // Additional Python parity cases
    { explicit: "", repo: "/var/folders/ab/c", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/private/tmp/repo", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "wave13-drill", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "test-epic", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: { PYTEST_CURRENT_TEST: "test_a.py::t" }, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: { UNITTEST_RUNNING: "1" }, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: { NODE_TEST_CONTEXT: "child-v8" }, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    // Free-text error/attrs marker only applies when epic is empty
    { explicit: "", repo: "/home/u/work/app", epic: "", error: "boom in /tmp/tmp.abc123", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", error: "boom in /tmp/tmp.abc123", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "", attrs: { path: "/tmp/pytest-of-u/r" }, env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", attrs: { path: "/tmp/pytest-of-u/r" }, env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    // cwd fallback and invalid/whitespace explicit fallthrough (without shadowing later valid candidates)
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: {}, cwd: "/tmp/workdir", expected: "test", explicitFlag: false },
    { explicit: "staging", repo: "/tmp/x", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    { explicit: "staging", repo: "/home/u/work/app", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    { explicit: "staging", traceEnv: "prod", repo: "/tmp/x", epic: "DRILL-01", env: {}, cwd: "/tmp/run", expected: "prod", explicitFlag: true },
    { explicit: "staging", traceEnv: "dev", repo: "/tmp/x", epic: "DRILL-01", env: { WORKFLOW_TRACE_ENV: "prod" }, cwd: "/tmp/run", expected: "prod", explicitFlag: true },
    { explicit: "staging", traceEnv: "", repo: "/home/u/work/app", epic: "PRO-10", env: { WORKFLOW_TRACE_ENV: "test" }, cwd: "/home/u/work", expected: "test", explicitFlag: true },
    { explicit: "   ", traceEnv: "  ", repo: "/tmp/x", epic: "DRILL-01", env: { WORKFLOW_TRACE_ENV: "PROD" }, cwd: "/tmp/run", expected: "prod", explicitFlag: true },
    { traceEnv: "prod", repo: "/tmp/x", epic: "DRILL-01", env: { WORKFLOW_TRACE_ENV: "test" }, cwd: "/tmp/run", expected: "prod", explicitFlag: true }
  ];

  for (const [i, c] of cases.entries()) {
    const info = resolveEnvInfo(c);
    assert.equal(detectEnv(c), c.expected, `case #${i} detectEnv`);
    assert.equal(info.env, c.expected, `case #${i} resolveEnvInfo.env`);
    assert.equal(info.envExplicit, c.explicitFlag, `case #${i} resolveEnvInfo.envExplicit`);
  }
});

test("PROP-B06 generative property: explicit/WORKFLOW_TRACE_ENV overrides all test markers deterministically", () => {
  const vectors = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, "fixtures", "detect-env-vectors.json"), "utf8")
  );
  for (const c of vectors.cases) {
    const vec = { env: {}, ...c };
    const info = resolveEnvInfo(vec);
    assert.equal(detectEnv(vec), c.expected[0], `golden ${c.id} detectEnv`);
    assert.deepEqual([info.env, info.envExplicit], c.expected, `golden ${c.id} resolveEnvInfo`);
    if (c.expectedUntrusted) {
      const untrustedInfo = resolveEnvInfo({ ...vec, trustTextMarkers: false });
      assert.deepEqual([untrustedInfo.env, untrustedInfo.envExplicit], c.expectedUntrusted, `golden ${c.id} untrusted`);
    }
  }

  let seed = 0x5eed1234;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = (arr) => arr[next() % arr.length];

  const explicits = ["", "   ", "test", "prod", "TEST", "PROD", "staging"];
  const wfEnvs = ["", "test", "prod", "dev"];
  const repos = ["", "/home/u/work/app", "/tmp/work/r", "/var/folders/a/b", "/private/tmp/z"];
  const epics = ["", "PRO-10", "DRILL-01", "demo", "wave13-drill"];
  const errors = ["", "ok", "failed at /tmp/tmp.xyz", "failed at /tmp/wave12-drill/x"];
  const cwds = ["", "/home/u/work", "/tmp/runner"];
  const flags = [{}, { NODE_TEST_CONTEXT: "child" }, { PYTEST_CURRENT_TEST: "x" }, { UNITTEST_RUNNING: "1" }];

  const cases = [];
  for (let i = 0; i < 250; i += 1) {
    const explicit = pick(explicits);
    const wfEnv = pick(wfEnvs);
    const repo = pick(repos);
    const epic = pick(epics);
    const error = pick(errors);
    const cwd = pick(cwds);
    const env = { ...pick(flags), ...(wfEnv ? { WORKFLOW_TRACE_ENV: wfEnv } : {}) };
    const attrs = next() % 2 === 0 ? { cwd: pick(errors) } : {};
    cases.push({ explicit, wfEnv, repo, epic, error, attrs, cwd, env });
  }

  const pyPath = path.resolve(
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
  let pyExpected = null;
  if (fs.existsSync(pyPath)) {
    const pyScript = [
      "import json, os, sys",
      "from unittest import mock",
      "sys.path.insert(0, sys.argv[1])",
      "import workflow_trace as wt",
      "out = []",
      "for c in json.loads(sys.stdin.read()):",
      "    tok = wt._ENV.set(c.get('traceEnv', ''))",
      "    try:",
      "        with mock.patch.dict(os.environ, c['env'], clear=True), mock.patch('os.getcwd', return_value=c['cwd']):",
      "            e, exp = wt.detect_env_with_meta(explicit=c['explicit'], epic=c['epic'], repo=c['repo'], error=c['error'], attrs=c['attrs'])",
      "            out.append([e, bool(exp)])",
      "    finally:",
      "        wt._ENV.reset(tok)",
      "print(json.dumps(out))"
    ].join("\n");
    pyExpected = JSON.parse(
      execFileSync("python3", ["-B", "-c", pyScript, path.dirname(pyPath)], {
        input: JSON.stringify([...vectors.cases.map((c) => ({ env: {}, ...c, explicit: c.explicit || "", epic: c.epic || "", repo: c.repo || "", error: c.error || "", attrs: c.attrs || {}, cwd: c.cwd || "/home/u/work" })), ...cases]),
        encoding: "utf8"
      })
    );
    vectors.cases.forEach((c, idx) => {
      assert.deepEqual(c.expected, pyExpected[idx], `golden ${c.id} drift vs workflow_trace.py`);
    });
    pyExpected = pyExpected.slice(vectors.cases.length);
  }

  for (const [i, c] of cases.entries()) {
    const info = resolveEnvInfo(c);
    assert.equal(detectEnv(c), info.env);
    if (pyExpected) {
      assert.deepEqual([info.env, info.envExplicit], pyExpected[i], `iter=${i} Python parity mismatch`);
    } else {
      const explicitCand = c.explicit.trim().toLowerCase();
      const wfCand = c.wfEnv.trim().toLowerCase();
      const raw = (explicitCand === "test" || explicitCand === "prod")
        ? explicitCand
        : (wfCand === "test" || wfCand === "prod")
          ? wfCand
          : "";
      assert.equal(info.envExplicit, Boolean(raw), `iter=${i} envExplicit mismatch`);
      if (raw) {
        assert.equal(info.env, raw, `iter=${i} explicit must win`);
      }
    }
  }
});

test("emitWorkflowSpan writes env_explicit, keeps repo up to 240 chars, caps error at 200 chars, and caps JSONL line <= 3800 UTF-8 bytes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-limits-"));
  try {
    const longRepo = "/tmp/" + "w".repeat(175);
    const overRepo = "/tmp/" + "r".repeat(260);
    const longError = "e".repeat(190) + " sk-secret-boundary-token-1234567890 " + "z".repeat(80);

    const explicitProd = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      traceEnv: "prod",
      repo: longRepo,
      epic: "DRILL-01",
      error: longError,
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, NODE_TEST_CONTEXT: "child" }
    });
    assert.equal(explicitProd.env, "prod");
    assert.equal(explicitProd.env_explicit, true);
    assert.equal(explicitProd.repo, longRepo, "repo <= 240 chars must not be truncated at 96");
    assert.ok(explicitProd.error.length <= 200, "error must be capped at 200 chars");
    assert.equal(explicitProd.error.includes("sk-"), false);
    assert.ok(explicitProd.error.includes("<redacted"));

    const implicitTest = emitWorkflowSpan({
      component: "pi_run",
      op: "run",
      repo: overRepo,
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir }
    });
    assert.equal(implicitTest.env, "test");
    assert.equal(implicitTest.env_explicit, false);
    assert.equal(implicitTest.repo.length, 240, "repo must be capped at 240 chars");

    // Step 1/2/3 JSONL <= 3800 bytes including multibyte UTF-8 and JSON escaping.
    emitWorkflowSpan({
      component: "pi_run",
      op: "huge_ascii",
      traceEnv: "test",
      repo: "/tmp/repo",
      error: "a".repeat(200),
      attrs: { blob: "x".repeat(5000), ok: true, count: 7 },
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir }
    });
    const manyKeys = {};
    for (let i = 0; i < 120; i += 1) {
      manyKeys[`ключ_${i}_🚀`] = "Значение🚀\"".repeat(30);
    }
    emitWorkflowSpan({
      component: "компонент_🚀".repeat(8),
      op: "оп_\"".repeat(20),
      traceId: "т\"\\n".repeat(40),
      traceEnv: "test",
      repo: "/tmp/" + "путь_🚀".repeat(40),
      error: "ошибка_🚀\"".repeat(30),
      attrs: manyKeys,
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir }
    });

    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const rawLines = fs.readFileSync(path.join(dir, files[0]), "utf8").split("\n").filter(Boolean);
    assert.equal(rawLines.length, 4);
    for (const line of rawLines) {
      assert.ok(Buffer.byteLength(`${line}\n`, "utf8") <= 3800, `line exceeded 3800 bytes: ${Buffer.byteLength(`${line}\n`, "utf8")}`);
      const parsed = JSON.parse(line);
      assert.equal(typeof parsed.env_explicit, "boolean");
      assert.ok(parsed.env === "test" || parsed.env === "prod");
    }
    const line2 = JSON.parse(rawLines[2]);
    assert.equal(line2.attrs.blob.length, 200, "single oversized string attr must be capped by sanitizeAttrs");
    assert.equal(line2.attrs.ok, true);
    assert.equal(line2.attrs.count, 7);
    assert.equal(JSON.parse(rawLines[3]).attrs._truncated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveTraceContext uses passed env instead of global process.env", () => {
  const prevTid = process.env.WORKFLOW_TRACE_ID;
  const prevPid = process.env.WORKFLOW_PARENT_SPAN_ID;
  process.env.WORKFLOW_TRACE_ID = "global-tid";
  process.env.WORKFLOW_PARENT_SPAN_ID = "global-pid";
  try {
    assert.deepEqual(
      resolveTraceContext("job-42", { WORKFLOW_TRACE_ID: "local-tid", WORKFLOW_PARENT_SPAN_ID: "local-pid" }),
      { traceId: "local-tid", parentSpanId: "local-pid" }
    );
    assert.deepEqual(resolveTraceContext("job-42", {}), { traceId: "job-42", parentSpanId: "" });
  } finally {
    if (prevTid === undefined) delete process.env.WORKFLOW_TRACE_ID;
    else process.env.WORKFLOW_TRACE_ID = prevTid;
    if (prevPid === undefined) delete process.env.WORKFLOW_PARENT_SPAN_ID;
    else process.env.WORKFLOW_PARENT_SPAN_ID = prevPid;
  }
});

test("credential/egress proxies forward explicit env without mutating process.env", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-proxy-env-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wf-proxy-home-"));
  const prevTrace = process.env.WORKFLOW_TRACE;
  // Set global WORKFLOW_TRACE=0 so any missed env forwarding silently drops the span.
  process.env.WORKFLOW_TRACE = "0";
  const snapBefore = workflowEnvSnapshot();

  const upstream = http.createServer((_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unavailable" }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  let credProxy = null;
  let egressDirect = null;
  let egressOpen = null;
  try {
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "env-test-provider": { baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, api: "openai-completions" }
        }
      })
    );

    const credEnv = {
      WORKFLOW_TRACE: "1",
      WORKFLOW_TRACE_DIR: dir,
      WORKFLOW_TRACE_ID: "cred-trace-1",
      WORKFLOW_PARENT_SPAN_ID: "cred-parent-1",
      WORKFLOW_TRACE_ENV: "test"
    };
    credProxy = await startCredentialProxy({
      homeDir: home,
      provider: "env-test-provider",
      model: "env-test-provider/m",
      authEntry: { key: "sk-fake-test-key-1234567890" },
      jobId: "cred-job",
      env: credEnv
    });
    assert.ok(credProxy);
    const credPort = Number(new URL(credProxy.url).port);
    const credRes = await sendHttpRequest({
      port: credPort,
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        authorization: `Bearer ${credProxy.token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ model: "masked", messages: [] })
    });
    assert.equal(credRes.status, 503);

    const egressEnv = {
      WORKFLOW_TRACE: "1",
      WORKFLOW_TRACE_DIR: dir,
      WORKFLOW_TRACE_ID: "egress-trace-1",
      WORKFLOW_PARENT_SPAN_ID: "egress-parent-1",
      WORKFLOW_TRACE_ENV: "test"
    };
    egressDirect = await startEgressProxy({ allow: [], jobId: "eg-direct", env: egressEnv });
    const blk1 = await sendHttpRequest({ port: egressDirect.port, reqPath: "http://blocked.example/" });
    assert.equal(blk1.status, 403);

    const openEnv = {
      WORKFLOW_TRACE: "1",
      WORKFLOW_TRACE_DIR: dir,
      WORKFLOW_TRACE_ID: "open-trace-1",
      WORKFLOW_PARENT_SPAN_ID: "open-parent-1",
      WORKFLOW_TRACE_ENV: "test"
    };
    egressOpen = await openEgressProxy(
      { mode: "docker", egress: { enabled: true, allow: ["allowed.example"] } },
      null,
      { jobId: "eg-open", runDocker: makeFakeDocker({ failNetworkRm: true }), env: openEnv }
    );
    const blk2 = await sendHttpRequest({ port: egressOpen.port, reqPath: "http://blocked-via-open.example/" });
    assert.equal(blk2.status, 403);
    await egressOpen.close();
    egressOpen = null;

    // Rollback removeNetwork path on relay startup failure also forwards env.
    const rollbackEnv = {
      WORKFLOW_TRACE: "1",
      WORKFLOW_TRACE_DIR: dir,
      WORKFLOW_TRACE_ID: "rollback-trace-1",
      WORKFLOW_PARENT_SPAN_ID: "rollback-parent-1",
      WORKFLOW_TRACE_ENV: "test"
    };
    await assert.rejects(
      openEgressProxy(
        { mode: "docker", egress: { enabled: true, allow: ["allowed.example"] } },
        null,
        { jobId: "eg-rollback", runDocker: makeFakeDocker({ failNetworkRm: true, failRelayStart: true }), env: rollbackEnv }
      )
    );

    assert.deepEqual(workflowEnvSnapshot(), snapBefore, "proxies must never mutate process.env");

    const spans = readSpans(dir);
    const byKey = (comp, op, tid) => spans.find((s) => s.component === comp && s.op === op && s.trace_id === tid);

    const credSpan = byKey("credential_proxy", "upstream_error", "cred-trace-1");
    assert.ok(credSpan, "credential_proxy upstream_error span must be written to passed WORKFLOW_TRACE_DIR");
    assert.equal(credSpan.parent_span_id, "cred-parent-1");
    assert.equal(credSpan.env, "test");
    assert.equal(credSpan.env_explicit, true);

    const directBlock = byKey("egress_proxy", "block", "egress-trace-1");
    assert.ok(directBlock, "startEgressProxy block span must be written to passed WORKFLOW_TRACE_DIR");
    assert.equal(directBlock.parent_span_id, "egress-parent-1");
    assert.equal(directBlock.env, "test");
    assert.equal(directBlock.env_explicit, true);

    const openBlock = byKey("egress_proxy", "block", "open-trace-1");
    assert.ok(openBlock, "openEgressProxy must forward env to startEgressProxy");
    assert.equal(openBlock.parent_span_id, "open-parent-1");
    assert.equal(openBlock.env, "test");
    assert.equal(openBlock.env_explicit, true);

    const openSummary = byKey("egress_proxy", "summary", "open-trace-1");
    assert.ok(openSummary, "openEgressProxy summary span must use passed env");
    assert.equal(openSummary.parent_span_id, "open-parent-1");
    assert.equal(openSummary.env, "test");
    assert.equal(openSummary.env_explicit, true);

    const openCleanupFail = byKey("egress_proxy", "cleanup_network_failed", "open-trace-1");
    assert.ok(openCleanupFail, "removeNetwork on close must use passed env");
    assert.equal(openCleanupFail.parent_span_id, "open-parent-1");
    assert.equal(openCleanupFail.env, "test");
    assert.equal(openCleanupFail.env_explicit, true);

    const rollbackCleanupFail = byKey("egress_proxy", "cleanup_network_failed", "rollback-trace-1");
    assert.ok(rollbackCleanupFail, "removeNetwork on rollback must use passed env");
    assert.equal(rollbackCleanupFail.parent_span_id, "rollback-parent-1");
    assert.equal(rollbackCleanupFail.env, "test");
    assert.equal(rollbackCleanupFail.env_explicit, true);
  } finally {
    await egressOpen?.close().catch(() => {});
    await egressDirect?.close().catch(() => {});
    await credProxy?.close().catch(() => {});
    await new Promise((resolve) => upstream.close(resolve));
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("detectEnv and resolveEnvInfo handle boundary prefixes, empty flags, case-insensitivity, and nullish inputs", () => {
  const cases = [
    // Non-prefix paths must NOT trigger test classification
    { explicit: "", repo: "/tmp", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    { explicit: "", repo: "/tmp-prod/app", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    { explicit: "", repo: "/home/u/tmp/app", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    { explicit: "", repo: "/var/folders-prod/a", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    { explicit: "", repo: "/private/tmp2/app", epic: "PRO-10", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    // cwd test prefixes and negative prefix boundaries
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: {}, cwd: "/var/folders/ab/cd/T/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: {}, cwd: "/private/tmp/work", expected: "test", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: {}, cwd: "/tmp-prod/work", expected: "prod", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: {}, cwd: "/home/u/tmp/work", expected: "prod", explicitFlag: false },
    // epic prefix boundaries
    { explicit: "", repo: "/home/u/work/app", epic: "MY-DRILL-01", env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    { explicit: "", repo: "/home/u/work/app", epic: "DRILL-", env: {}, cwd: "/home/u/work", expected: "test", explicitFlag: false },
    // Empty test env flags do not trigger test
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: { PYTEST_CURRENT_TEST: "", UNITTEST_RUNNING: "", NODE_TEST_CONTEXT: "" }, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    // Mixed-case/whitespace WORKFLOW_TRACE_ENV vs invalid value
    { explicit: "", repo: "/tmp/x", epic: "DRILL-01", env: { WORKFLOW_TRACE_ENV: "  Prod  " }, cwd: "/tmp/run", expected: "prod", explicitFlag: true },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: { WORKFLOW_TRACE_ENV: "  Test  " }, cwd: "/home/u/work", expected: "test", explicitFlag: true },
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: { WORKFLOW_TRACE_ENV: "production" }, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    // Non-matching error text with empty epic stays prod
    { explicit: "", repo: "/home/u/work/app", epic: "", error: "network timeout", attrs: { host: "example.com" }, env: {}, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    // Nullish and unconvertible inputs handling
    { explicit: "", repo: "/home/u/work/app", epic: "PRO-10", env: null, cwd: "/home/u/work", expected: "prod", explicitFlag: false },
    { explicit: Object.create(null), traceEnv: Object.create(null), repo: "/home/u/work/app", epic: "PRO-10", env: { WORKFLOW_TRACE_ENV: "prod" }, cwd: "/tmp/run", expected: "prod", explicitFlag: true },
    { explicit: null, traceEnv: undefined, repo: "/home/u/work/app", epic: "PRO-10", env: { WORKFLOW_TRACE_ENV: Object.create(null) }, cwd: "/home/u/work", expected: "prod", explicitFlag: false }
  ];

  for (const [i, c] of cases.entries()) {
    const info = resolveEnvInfo(c);
    assert.equal(detectEnv(c), c.expected, `boundary case #${i} detectEnv`);
    assert.equal(info.env, c.expected, `boundary case #${i} resolveEnvInfo.env`);
    assert.equal(info.envExplicit, c.explicitFlag, `boundary case #${i} resolveEnvInfo.envExplicit`);
  }
  assert.doesNotThrow(() => detectEnv(undefined));
});

test("emitWorkflowSpan enforces exact repo=240, error=200, WORKFLOW_TRACE_ENV=prod override, and <=3800 byte cap with oversized core fields", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-exact-"));
  try {
    const repo97 = "/tmp/" + "a".repeat(92);
    const repo240 = "/tmp/" + "b".repeat(235);
    const repo241 = "/tmp/" + "c".repeat(236);
    assert.equal(repo97.length, 97);
    assert.equal(repo240.length, 240);
    assert.equal(repo241.length, 241);

    const r97 = emitWorkflowSpan({ component: "pi_run", op: "r97", repo: repo97, env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir } });
    const r240 = emitWorkflowSpan({ component: "pi_run", op: "r240", repo: repo240, env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir } });
    const r241 = emitWorkflowSpan({ component: "pi_run", op: "r241", repo: repo241, env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir } });
    assert.equal(r97.repo.length, 97);
    assert.equal(r240.repo.length, 240);
    assert.equal(r241.repo.length, 240);

    const err200 = "e".repeat(200);
    const err201 = "e".repeat(201);
    const errSecretAcross200 = "x".repeat(189) + " sk-boundary-secret-1234567890abcdef";
    const e200 = emitWorkflowSpan({ component: "pi_run", op: "e200", error: err200, env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir } });
    const e201 = emitWorkflowSpan({ component: "pi_run", op: "e201", error: err201, env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir } });
    const eSec = emitWorkflowSpan({ component: "pi_run", op: "eSec", error: errSecretAcross200, env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir } });
    assert.equal(e200.error.length, 200);
    assert.equal(e201.error.length, 200);
    assert.ok(eSec.error.length <= 200);
    assert.equal(eSec.error.includes("sk-"), false);
    assert.ok(eSec.error.includes("<redacted"));

    // WORKFLOW_TRACE_ENV=prod passed via env overrides /tmp/, DRILL-, and test runner env flags
    const wfProd = emitWorkflowSpan({
      component: "pi_run",
      op: "wf_prod",
      repo: "/tmp/test-repo",
      epic: "DRILL-01",
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, WORKFLOW_TRACE_ENV: "prod", NODE_TEST_CONTEXT: "child", PYTEST_CURRENT_TEST: "x" }
    });
    assert.equal(wfProd.env, "prod");
    assert.equal(wfProd.env_explicit, true);

    // Extreme multibyte UTF-8 + escaped strings in every field still stay <= 3800 bytes and valid JSON
    const huge = emitWorkflowSpan({
      component: "comp_🚀\"".repeat(100),
      op: "op_🚀\\".repeat(100),
      traceId: "tid_🚀\n".repeat(100),
      parentSpanId: "pid_🚀\"".repeat(100),
      repo: "/tmp/" + "репо_🚀".repeat(200),
      epic: "эпик_🚀".repeat(100),
      taskId: "таск_🚀".repeat(100),
      model: "модель_🚀".repeat(100),
      error: "ошибка_🚀\"".repeat(100),
      attrs: { huge: "данные_🚀\\\"".repeat(500) },
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, WORKFLOW_TRACE_ENV: "test" }
    });
    assert.ok(huge);

    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const rawLines = fs.readFileSync(path.join(dir, files[0]), "utf8").split("\n").filter(Boolean);
    assert.equal(rawLines.length, 8);
    for (const line of rawLines) {
      assert.ok(Buffer.byteLength(`${line}\n`, "utf8") <= 3800, `line exceeded 3800 bytes: ${Buffer.byteLength(`${line}\n`, "utf8")}`);
      const parsed = JSON.parse(line);
      assert.equal(parsed.v, 1);
      assert.equal(typeof parsed.env_explicit, "boolean");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runPiTurn and runPiRpcTurn forward explicit env to openCredentialProxy and openEgressProxy without mutating process.env", async () => {
  const { spawn } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-turn-proxy-env-"));
  const traceDir = path.join(tmp, "traces");
  const unusedGlobalDir = path.join(tmp, "global-traces");
  const fakeHome = path.join(tmp, "home");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(traceDir, { recursive: true });
  fs.mkdirSync(unusedGlobalDir, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".pi", "agent"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const upstream = http.createServer((_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "upstream unavailable" }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  fs.writeFileSync(
    path.join(fakeHome, ".pi", "agent", "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-turn-forward-key" } })
  );
  fs.writeFileSync(
    path.join(fakeHome, ".pi", "agent", "models.json"),
    JSON.stringify({
      providers: {
        anthropic: { baseUrl: `http://127.0.0.1:${upstreamPort}/anthropic`, api: "anthropic-messages" }
      }
    })
  );

  const dockerScript = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const args = process.argv.slice(2);
const stateFile = process.env.FAKE_DOCKER_STATE;
const load = () => (stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { containers: {}, networks: {}, relayPort: null });
const save = (s) => { if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(s)); };

if (args[0] === "ps") {
  process.exit(0);
}
if (args[0] === "network" && args[1] === "inspect") {
  const s = load();
  const net = s.networks[args.at(-1)];
  if (!net) process.exit(1);
  if (args.includes("{{.Internal}}")) process.stdout.write(String(net.internal) + "\\n");
  else if (args.includes("{{json .Labels}}")) process.stdout.write(JSON.stringify(net.labels || {}) + "\\n");
  else process.stdout.write("{}\\n");
  process.exit(0);
}
if (args[0] === "network" && args[1] === "create") {
  const s = load();
  const name = args.at(-1);
  s.networks[name] = { name, internal: args.includes("--internal"), labels: {} };
  save(s);
  process.stdout.write(name + "\\n");
  process.exit(0);
}
if (args[0] === "network" && args[1] === "rm") {
  const s = load();
  delete s.networks[args[2]];
  save(s);
  process.exit(0);
}
if (args[0] === "network" && args[1] === "connect") {
  process.exit(0);
}
if (args[0] === "create") {
  const s = load();
  const name = args[args.indexOf("--name") + 1];
  const m = /net\\.connect\\((\\d+),/.exec(args.at(-1) || "");
  if (m) s.relayPort = Number(m[1]);
  s.containers[name] = { name, running: false };
  save(s);
  process.stdout.write(name + "\\n");
  process.exit(0);
}
if (args[0] === "start") {
  const s = load();
  if (s.containers[args[1]]) s.containers[args[1]].running = true;
  save(s);
  process.exit(0);
}
if (args[0] === "exec") process.exit(0);
if (args[0] === "inspect") {
  const s = load();
  const c = s.containers[args.at(-1)];
  if (!c) process.exit(1);
  if (args.includes("{{.State.Running}}")) process.stdout.write(String(c.running) + "\\n");
  else process.stdout.write("{}\\n");
  process.exit(0);
}
if (args[0] === "rm") {
  const s = load();
  delete s.containers[args.at(-1)];
  save(s);
  process.exit(0);
}
if (args[0] === "run") {
  const mounts = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "-v" && args[i + 1]) {
      const parts = args[i + 1].split(":");
      if (parts.length >= 2) mounts[parts[1]] = parts[0];
      i += 1;
    }
  }
  const s = load();
  const hitCred = () => new Promise((resolve) => {
    const modelsPath = mounts["/pi-agent/models.json"];
    const authPath = mounts["/pi-agent/auth.json"];
    if (!modelsPath || !authPath || !fs.existsSync(modelsPath) || !fs.existsSync(authPath)) return resolve();
    const models = JSON.parse(fs.readFileSync(modelsPath, "utf8"));
    const auth = JSON.parse(fs.readFileSync(authPath, "utf8"));
    const baseUrl = models?.providers?.sandbox?.baseUrl;
    const token = auth?.sandbox?.key;
    if (!baseUrl || !token) return resolve();
    const u = new URL(baseUrl.replace("host.docker.internal", "127.0.0.1"));
    const req = http.request({
      host: "127.0.0.1",
      port: Number(u.port),
      method: "POST",
      path: u.pathname.replace(/\\/$/, "") + "/v1/messages",
      headers: {
        "x-api-key": token,
        "authorization": "Bearer " + token,
        "content-type": "application/json"
      }
    }, (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", resolve);
    req.end(JSON.stringify({ model: "agent-model", messages: [] }));
  });
  const hitEgress = () => new Promise((resolve) => {
    if (!s.relayPort) return resolve();
    const req = http.request({
      host: "127.0.0.1",
      port: s.relayPort,
      method: "GET",
      path: "http://blocked-from-turn.example/"
    }, (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", resolve);
    req.end();
  });
  const hookFile = mounts["/pi-traces/hook-events.jsonl"];
  if (hookFile) {
    fs.writeFileSync(hookFile, JSON.stringify({ component: "hook.test-guard", op: "nudge", status: "ok" }) + "\\n", "utf8");
  }
  Promise.all([hitCred(), hitEgress()]).then(() => {
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    process.exit(0);
  });
}
`;
  fs.writeFileSync(path.join(binDir, "docker"), dockerScript, { mode: 0o755 });

  const stateFile = path.join(tmp, "docker-state.json");
  const script = `
    import assert from "node:assert/strict";
    import { normalizeSandbox } from ${JSON.stringify(path.resolve("plugins/pi/scripts/lib/sandbox.mjs"))};
    import { runPiTurn } from ${JSON.stringify(path.resolve("plugins/pi/scripts/lib/pi.mjs"))};
    import { runPiRpcTurn } from ${JSON.stringify(path.resolve("plugins/pi/scripts/lib/rpc.mjs"))};

    const snapBefore = {
      WORKFLOW_TRACE: process.env.WORKFLOW_TRACE,
      WORKFLOW_TRACE_DIR: process.env.WORKFLOW_TRACE_DIR,
      WORKFLOW_TRACE_ID: process.env.WORKFLOW_TRACE_ID,
      WORKFLOW_TRACE_ENV: process.env.WORKFLOW_TRACE_ENV
    };

    for (const [mode, runner] of [["json", runPiTurn], ["rpc", runPiRpcTurn]]) {
      const turnEnv = {
        ...process.env,
        WORKFLOW_TRACE: "1",
        WORKFLOW_TRACE_DIR: ${JSON.stringify(traceDir)},
        WORKFLOW_TRACE_ID: "turn-" + mode + "-tid",
        WORKFLOW_PARENT_SPAN_ID: "turn-" + mode + "-pid",
        WORKFLOW_TRACE_ENV: "test"
      };
      const sandbox = normalizeSandbox({
        mode: "docker",
        profileName: "wf-fwd-" + mode + "-" + Date.now(),
        maxConcurrent: 1,
        auth: true,
        provider: "anthropic",
        egress: { enabled: true, allow: ["pypi.org"] }
      });
      const res = await runner({
        cwd: process.cwd(),
        prompt: "hi",
        jobId: "turn-fwd-" + mode,
        model: "claude-sonnet-4-5",
        timeoutMs: 10000,
        settleGraceMs: 20,
        env: turnEnv,
        sandbox
      });
      assert.equal(res.exitStatus, 0, mode + " turn should succeed: " + JSON.stringify(res));
    }

    assert.deepEqual({
      WORKFLOW_TRACE: process.env.WORKFLOW_TRACE,
      WORKFLOW_TRACE_DIR: process.env.WORKFLOW_TRACE_DIR,
      WORKFLOW_TRACE_ID: process.env.WORKFLOW_TRACE_ID,
      WORKFLOW_TRACE_ENV: process.env.WORKFLOW_TRACE_ENV
    }, snapBefore, "runPiTurn and runPiRpcTurn must not mutate process.env");
  `;

  try {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        HOME: fakeHome,
        PATH: `${binDir}:${process.env.PATH}`,
        FAKE_DOCKER_STATE: stateFile,
        PI_PROXY_SETTLE_MS: "0",
        WORKFLOW_TRACE: "0",
        WORKFLOW_TRACE_DIR: unusedGlobalDir,
        WORKFLOW_TRACE_ID: "global-unused-tid",
        WORKFLOW_TRACE_ENV: "prod"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (c) => { stderr += String(c); });
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0, `child failed (${code}): ${stderr}`);

    assert.equal(fs.readdirSync(unusedGlobalDir).length, 0, "global WORKFLOW_TRACE=0 / WORKFLOW_TRACE_DIR must not receive spans");
    const spans = readSpans(traceDir);
    for (const mode of ["json", "rpc"]) {
      const tid = `turn-${mode}-tid`;
      const pid = `turn-${mode}-pid`;
      const credSpan = spans.find((s) => s.component === "credential_proxy" && s.op === "upstream_error" && s.trace_id === tid);
      assert.ok(credSpan, `${mode}: credential_proxy upstream_error span must be emitted via forwarded env`);
      assert.equal(credSpan.parent_span_id, pid);
      assert.equal(credSpan.env, "test");
      assert.equal(credSpan.env_explicit, true);

      const egressBlock = spans.find((s) => s.component === "egress_proxy" && s.op === "block" && s.trace_id === tid);
      assert.ok(egressBlock, `${mode}: egress_proxy block span must be emitted via forwarded env`);
      assert.equal(egressBlock.parent_span_id, pid);
      assert.equal(egressBlock.env, "test");
      assert.equal(egressBlock.env_explicit, true);

      const egressSummary = spans.find((s) => s.component === "egress_proxy" && s.op === "summary" && s.trace_id === tid);
      assert.ok(egressSummary, `${mode}: egress_proxy summary span must be emitted via forwarded env`);
      assert.equal(egressSummary.parent_span_id, pid);
      assert.equal(egressSummary.env, "test");
      assert.equal(egressSummary.env_explicit, true);

      const hookSpan = spans.find((s) => s.component === "hook.test-guard" && s.op === "nudge" && s.trace_id === tid);
      assert.ok(hookSpan, `${mode}: hook_trace_bridge span must be emitted via forwarded env`);
      assert.equal(hookSpan.parent_span_id, pid);
      assert.equal(hookSpan.env, "test");
      assert.equal(hookSpan.env_explicit, true);
    }
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveEnvInfo and emitWorkflowSpan support trustTextMarkers=false without breaking default Python parity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trust-markers-"));
  try {
    const baseOpts = {
      repo: "/home/u/work/prod-app",
      epic: "",
      error: "blocked /tmp/tmp.spoof",
      attrs: { path: "/tmp/pytest-of-u/x", cwd: "/var/folders/a/b/T/x" },
      cwd: "/home/u/work/prod-app",
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir }
    };

    const trusted = resolveEnvInfo(baseOpts);
    assert.equal(trusted.env, "test");
    assert.equal(trusted.envExplicit, false);

    const untrusted = resolveEnvInfo({ ...baseOpts, trustTextMarkers: false });
    assert.equal(untrusted.env, "prod");
    assert.equal(untrusted.envExplicit, false);

    // Host repo /tmp/ prefix still classifies as test even with trustTextMarkers=false.
    const tmpRepoUntrusted = resolveEnvInfo({
      ...baseOpts,
      repo: "/tmp/real-test-repo",
      trustTextMarkers: false
    });
    assert.equal(tmpRepoUntrusted.env, "test");
    assert.equal(tmpRepoUntrusted.envExplicit, false);

    const spanTrusted = emitWorkflowSpan({ component: "hook.protect-secrets", op: "deny", ...baseOpts });
    const spanUntrusted = emitWorkflowSpan({
      component: "hook.protect-secrets",
      op: "deny",
      trustTextMarkers: false,
      ...baseOpts
    });
    assert.equal(spanTrusted.env, "test");
    assert.equal(spanTrusted.env_explicit, false);
    assert.equal(spanUntrusted.env, "prod");
    assert.equal(spanUntrusted.env_explicit, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("emitWorkflowSpan applies isExtraTestEpic to host WORKFLOW_EPIC even when trustTextMarkers=false", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-extra-epic-untrusted-"));
  try {
    for (const hostEpic of ["test-foo", "scen-1"]) {
      const span = emitWorkflowSpan({
        component: "hook.protect-secrets",
        op: "deny",
        repo: "/home/u/work/prod-app",
        trustTextMarkers: false,
        env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir, WORKFLOW_EPIC: hostEpic }
      });
      assert.ok(span);
      assert.equal(span.env, "test", `host WORKFLOW_EPIC=${hostEpic} must classify as test`);
      assert.equal(span.env_explicit, false);
    }

    const spoofedAttr = emitWorkflowSpan({
      component: "hook.protect-secrets",
      op: "deny",
      repo: "/home/u/work/prod-app",
      attrs: { repo_path: "/tmp/spoof" },
      trustTextMarkers: false,
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: dir }
    });
    assert.ok(spoofedAttr);
    assert.equal(spoofedAttr.env, "prod", "untrusted attrs.repo_path must not force test when trustTextMarkers=false");
    assert.equal(spoofedAttr.env_explicit, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
