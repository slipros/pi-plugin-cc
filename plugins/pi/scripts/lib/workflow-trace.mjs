import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Lightweight append-only JSONL span writer compatible with `agent-trace workflows`
 * (`~/.gemini/state/workflow-traces/YYYY-MM.jsonl`, schema v1).
 *
 * Disabled when `WORKFLOW_TRACE=0`. Errors while writing telemetry never fail
 * an agent run.
 */

function isEnabled(env = process.env) {
  return String(env.WORKFLOW_TRACE ?? "1").trim() !== "0";
}

function traceDir(env = process.env) {
  if (env.WORKFLOW_TRACE_DIR && env.WORKFLOW_TRACE_DIR.trim()) {
    return env.WORKFLOW_TRACE_DIR.trim();
  }
  return path.join(os.homedir(), ".gemini", "state", "workflow-traces");
}

function randomSpanId() {
  return crypto.randomBytes(6).toString("hex");
}

function defaultTraceId(fallbackJobId = null, env = process.env) {
  const fromEnv = String(env.WORKFLOW_TRACE_ID ?? "").trim();
  if (fromEnv) {
    return fromEnv;
  }
  if (fallbackJobId && String(fallbackJobId).trim()) {
    return String(fallbackJobId).trim();
  }
  return `pi-${randomSpanId()}`;
}

export function emitWorkflowSpan({
  component,
  op,
  status = "ok",
  durationMs = 0,
  traceId = null,
  spanId = null,
  parentSpanId = "",
  epic = "",
  taskId = "",
  repo = "",
  model = "",
  error = "",
  attrs = {},
  env = process.env
} = {}) {
  if (!isEnabled(env) || !component || !op) {
    return null;
  }
  const now = new Date();
  const month = now.toISOString().slice(0, 7);
  const record = {
    v: 1,
    ts: now.toISOString(),
    trace_id: traceId || defaultTraceId(null, env),
    span_id: spanId || randomSpanId(),
    parent_span_id: parentSpanId || String(env.WORKFLOW_PARENT_SPAN_ID ?? ""),
    component: String(component),
    op: String(op),
    status: String(status),
    duration_ms: Math.max(0, Math.round(Number(durationMs) || 0)),
    epic: String(epic || env.WORKFLOW_EPIC || ""),
    task_id: String(taskId || env.WORKFLOW_TASK_ID || ""),
    repo: String(repo || env.WORKFLOW_REPO || ""),
    model: String(model || ""),
    error: String(error || "").slice(0, 500),
    attrs: attrs && typeof attrs === "object" ? attrs : {}
  };
  try {
    const dir = traceDir(env);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${month}.jsonl`), `${JSON.stringify(record)}\n`, "utf8");
    return record;
  } catch {
    return null;
  }
}

export function resolveTraceContext(jobId = null, env = process.env) {
  return {
    traceId: defaultTraceId(jobId, env),
    parentSpanId: String(env.WORKFLOW_PARENT_SPAN_ID ?? "")
  };
}
