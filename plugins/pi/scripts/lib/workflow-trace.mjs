import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { redactSecrets } from "./redact.mjs";

/**
 * Lightweight append-only JSONL span writer compatible with `agent-trace workflows`
 * (`~/.gemini/state/workflow-traces/YYYY-MM.jsonl`, schema v1).
 *
 * Disabled when `WORKFLOW_TRACE=0`. Errors while writing telemetry never fail
 * an agent run.
 */

function isEnabled(env = process.env) {
  return String(env?.WORKFLOW_TRACE ?? "1").trim() !== "0";
}

function traceDir(env = process.env) {
  if (env?.WORKFLOW_TRACE_DIR && String(env.WORKFLOW_TRACE_DIR).trim()) {
    return String(env.WORKFLOW_TRACE_DIR).trim();
  }
  return path.join(os.homedir(), ".gemini", "state", "workflow-traces");
}

function randomSpanId() {
  return crypto.randomBytes(6).toString("hex");
}

function safeString(value) {
  try {
    return value == null ? "" : String(value);
  } catch {
    return "";
  }
}

function defaultTraceId(fallbackJobId = null, env = process.env) {
  const fromEnv = safeString(env?.WORKFLOW_TRACE_ID).trim();
  if (fromEnv) {
    return fromEnv;
  }
  const job = safeString(fallbackJobId).trim();
  if (job) {
    return job;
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
  sessionId = "",
  runId = "",
  traceEnv = "",
  epic = "",
  taskId = "",
  repo = "",
  model = "",
  error = "",
  attrs = {},
  env = process.env
} = {}) {
  try {
    if (!isEnabled(env) || !component || !op) {
      return null;
    }
    const now = new Date();
    const month = now.toISOString().slice(0, 7);
    const cleanError = redactSecrets(safeString(error)).slice(0, 500);
    const resolvedEpic = redactSecrets(safeString(epic || env?.WORKFLOW_TRACE_EPIC || env?.WORKFLOW_EPIC).trim()).slice(0, 96);
    const resolvedTaskId = redactSecrets(safeString(taskId || env?.WORKFLOW_TRACE_TASK_ID || env?.WORKFLOW_TASK_ID).trim()).slice(0, 64);
    const resolvedRepo = redactSecrets(safeString(repo || env?.WORKFLOW_TRACE_REPO || env?.WORKFLOW_REPO).trim()).slice(0, 96);
    const rawTraceEnv = safeString(traceEnv || env?.WORKFLOW_TRACE_ENV).trim().toLowerCase();
    const isTestTarget =
      resolvedEpic.startsWith("DRILL-")
      || /^\/(?:tmp|var\/folders|private\/tmp)\//.test(resolvedRepo);
    const resolvedEnv =
      rawTraceEnv === "test" || isTestTarget
        ? "test"
        : rawTraceEnv === "prod"
          ? "prod"
          : env?.NODE_TEST_CONTEXT
            ? "test"
            : "prod";
    const rawSessionId =
      safeString(sessionId).trim()
      || safeString(env?.WORKFLOW_SESSION_ID).trim()
      || (safeString(env?.ANTIGRAVITY_CONVERSATION_ID).trim() ? `agy:${safeString(env.ANTIGRAVITY_CONVERSATION_ID).trim()}` : "");
    const resolvedSessionId = redactSecrets(rawSessionId).slice(0, 80);
    const attrJobId = safeString(attrs?.job_id || attrs?.pi_job_id).trim();
    const rawRunId =
      safeString(runId).trim()
      || (attrJobId ? (attrJobId.includes(":") ? attrJobId : `pi:${attrJobId}`) : "")
      || resolvedSessionId;
    const resolvedRunId = redactSecrets(rawRunId).slice(0, 80);
    const record = {
      v: 1,
      ts: now.toISOString(),
      trace_id: redactSecrets(safeString(traceId).trim() || defaultTraceId(null, env)).slice(0, 64),
      span_id: safeString(spanId).trim() || randomSpanId(),
      parent_span_id: redactSecrets(safeString(parentSpanId).trim() || safeString(env?.WORKFLOW_PARENT_SPAN_ID).trim()).slice(0, 64),
      component: safeString(component),
      op: safeString(op),
      status: safeString(status),
      duration_ms: Math.max(0, Math.round(Number(durationMs) || 0)),
      env: resolvedEnv,
      session_id: resolvedSessionId || resolvedRunId,
      run_id: resolvedRunId,
      epic: resolvedEpic,
      task_id: resolvedTaskId,
      repo: resolvedRepo,
      model: safeString(model),
      error: cleanError,
      attrs: attrs && typeof attrs === "object" ? attrs : {}
    };
    const dir = traceDir(env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, `${month}.jsonl`), `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    return record;
  } catch {
    return null;
  }
}

export function resolveTraceContext(jobId = null, env = process.env) {
  return {
    traceId: defaultTraceId(jobId, env),
    parentSpanId: safeString(env?.WORKFLOW_PARENT_SPAN_ID)
  };
}

/**
 * Maps raw HTTP statuses or error messages into a compact enum so
 * `agent-trace workflows` can aggregate failures without regexing free text.
 */
export function classifyErrorKind(opts = {}) {
  const { status = null, error = "", fallback = "" } = opts && typeof opts === "object" ? opts : {};
  const code = typeof status === "number" && Number.isFinite(status) ? status : null;
  if (code === 429) {
    return "rate_limit_429";
  }
  if (code === 503) {
    return "upstream_503";
  }
  if (code !== null && code >= 500) {
    return "upstream_5xx";
  }
  if (code === 403) {
    return "forbidden_403";
  }
  const msg = safeString(error).trim().toLowerCase();
  if (!msg) {
    return fallback || (code !== null && code >= 400 ? "http_4xx" : "ok");
  }
  if (/\b503\b/.test(msg) || msg.includes("account authentication is unavailable") || msg.includes("inference admission is unavailable") || msg.includes("endpoint is unavailable")) {
    return "upstream_503";
  }
  if (/\b429\b/.test(msg) || msg.includes("rate limit")) {
    return "rate_limit_429";
  }
  if (msg.includes("blocked by egress") || msg.includes("egress proxy") || msg.includes("egress allowlist")) {
    return "egress_blocked";
  }
  if (msg.includes("docker:") || msg.includes("failed to create task") || msg.includes("docker daemon")) {
    return "docker_error";
  }
  if (msg.includes("und_err_connect_timeout") || msg.includes("connect timeout")) {
    return "connect_timeout";
  }
  if (msg.includes("upstream timed out") || msg.includes("upstream timeout")) {
    return "upstream_timeout";
  }
  if (msg.includes("etimedout") || msg.includes("timed out") || msg.includes("timeout")) {
    return "timeout";
  }
  if (msg.includes("truncated") || msg.includes("output ceiling")) {
    return "truncated";
  }
  return fallback || "agent_error";
}

/**
 * Picks the most specific error_kind across an array of error messages
 * (skipping generic messages like "pi produced no assistant output." when a
 * later entry carries the real root cause).
 */
export function classifyFirstError(errors = [], fallback = "agent_error") {
  const list = Array.isArray(errors) ? errors : [];
  for (const item of list) {
    const kind = classifyErrorKind({ error: item, fallback: "agent_error" });
    if (kind !== "agent_error" && kind !== "ok") {
      return kind;
    }
  }
  return fallback;
}
