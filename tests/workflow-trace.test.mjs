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

test("emitWorkflowSpan is a no-op when WORKFLOW_TRACE=0", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-trace-off-"));
  try {
    const rec = emitWorkflowSpan({
      component: "git_proxy",
      op: "summary",
      env: { WORKFLOW_TRACE: "0", WORKFLOW_TRACE_DIR: dir }
    });
    assert.equal(rec, null);
    assert.equal(fs.readdirSync(dir).length, 0);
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
