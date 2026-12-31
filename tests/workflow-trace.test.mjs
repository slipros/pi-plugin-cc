import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { classifyErrorKind, classifyFirstError, emitWorkflowSpan, resolveTraceContext } from "../plugins/pi/scripts/lib/workflow-trace.mjs";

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

test("emitWorkflowSpan is a no-op when WORKFLOW_TRACE is disabled (0/false/off/no)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-off-"));
  try {
    for (const val of ["0", "false", "FALSE", "off", "Off", "no", "NO", " false "]) {
      const rec = emitWorkflowSpan({
        component: "git_proxy",
        op: "summary",
        env: { WORKFLOW_TRACE: val, WORKFLOW_TRACE_DIR: dir }
      });
      assert.equal(rec, null, `WORKFLOW_TRACE=${JSON.stringify(val)} must disable tracing`);
    }
    assert.equal(fs.readdirSync(dir).length, 0);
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
    assert.equal(rec.error.includes("sk-secret-token-1234567890"), false);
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
