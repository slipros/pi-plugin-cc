import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { flushHookTraceBridge, prepareHookTraceBridge } from "../plugins/pi/scripts/lib/hook-trace-bridge.mjs";

test("hook trace bridge prepares per-run file, re-signs with host trace metadata, and cleans up", () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-out-"));
  const env = {
    WORKFLOW_TRACE: "1",
    WORKFLOW_TRACE_DIR: traceDir,
    WORKFLOW_TRACE_ID: "host-trace-123",
    WORKFLOW_PARENT_SPAN_ID: "parent-span-456",
    WORKFLOW_TRACE_EPIC: "my-epic",
    WORKFLOW_TRACE_TASK_ID: "task-01",
    WORKFLOW_TRACE_REPO: "yadro"
  };
  try {
    const bridge = prepareHookTraceBridge({ jobId: "job-789", env });
    assert.ok(bridge?.hostFile);
    assert.ok(fs.existsSync(bridge.hostFile));
    assert.ok(bridge.mount.endsWith(":/pi-traces/hook-events.jsonl:rw"));

    // Simulate container writing spoofed trace_id and a hook span
    fs.writeFileSync(
      bridge.hostFile,
      JSON.stringify({
        v: 1,
        trace_id: "spoofed-container-trace",
        component: "hook.protect-secrets",
        op: "deny",
        status: "blocked",
        error: "blocked secret access",
        attrs: { tool: "bash" }
      }) + "\n",
      "utf8"
    );

    const count = flushHookTraceBridge(bridge, { jobId: "job-789", cwd: "/tmp/yadro", env });
    assert.equal(count, 1);
    assert.equal(fs.existsSync(bridge.hostFile), false, "temp bridge file must be removed");

    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const rec = JSON.parse(fs.readFileSync(path.join(traceDir, files[0]), "utf8").trim());
    assert.equal(rec.trace_id, "host-trace-123");
    assert.equal(rec.parent_span_id, "parent-span-456");
    assert.equal(rec.component, "hook.protect-secrets");
    assert.equal(rec.op, "deny");
    assert.equal(rec.status, "blocked");
    assert.equal(rec.attrs.job_id, "job-789");
    assert.equal(rec.attrs.sandbox, true);
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("hook trace bridge redacts secrets in attrs and clamps untrusted op/component", () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-sec-"));
  const env = { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: traceDir, WORKFLOW_TRACE_ID: "host-sec-1" };
  try {
    const bridge = prepareHookTraceBridge({ jobId: "j-sec", env });
    fs.writeFileSync(
      bridge.hostFile,
      JSON.stringify({
        component: "evil/../../comp",
        op: "bdd_pipeline_run",
        status: "hijacked",
        attrs: { token: "sk-1234567890abcdef123456", note: "leak sk-1234567890abcdef123456" }
      }) + "\n",
      "utf8"
    );
    const n = flushHookTraceBridge(bridge, { jobId: "j-sec", cwd: "/tmp/r", env });
    assert.equal(n, 1);
    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    const raw = fs.readFileSync(path.join(traceDir, files[0]), "utf8");
    assert.ok(!raw.includes("sk-1234567890abcdef123456"), "raw secret in attrs must be redacted");
    const rec = JSON.parse(raw.trim());
    assert.equal(rec.component, "hook.unknown");
    assert.equal(rec.op, "nudge");
    assert.equal(rec.attrs.token, "<redacted>");
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("hook trace bridge preserves inject and converted ops while clamping unknown ops", () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-ops-"));
  const env = { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: traceDir, WORKFLOW_TRACE_ID: "host-ops-1" };
  try {
    const bridge = prepareHookTraceBridge({ jobId: "j-ops", env });
    fs.writeFileSync(
      bridge.hostFile,
      [
        JSON.stringify({ component: "hook.context-inject", op: "inject", status: "ok" }),
        JSON.stringify({ component: "hook.output-convert", op: "converted", status: "ok" }),
        JSON.stringify({ component: "hook.other", op: "unexpected_op", status: "ok" })
      ].join("\n") + "\n",
      "utf8"
    );
    const n = flushHookTraceBridge(bridge, { jobId: "j-ops", cwd: "/tmp/r", env });
    assert.equal(n, 3);
    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    const recs = fs
      .readFileSync(path.join(traceDir, files[0]), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      recs.map((r) => r.op),
      ["inject", "converted", "nudge"]
    );
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("hook trace bridge is disabled when WORKFLOW_TRACE=0", () => {
  assert.equal(prepareHookTraceBridge({ jobId: "j1", env: { WORKFLOW_TRACE: "0" } }), null);
});
