import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { emitWorkflowSpan, resolveTraceContext } from "../plugins/pi/scripts/lib/workflow-trace.mjs";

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
