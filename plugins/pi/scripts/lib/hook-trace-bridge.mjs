/**
 * Per-run isolated hook-trace bridge for Docker sandboxes.
 *
 * Mounts a single empty ephemeral file (`/pi-traces/hook-events.jsonl:rw`)
 * into each container instead of exposing the host's shared `workflow-traces`
 * directory. After container exit, the host reads the file (refusing symlinks,
 * capped by bytes/lines), validates & redacts every field (including `attrs`),
 * re-signs with authoritative host trace metadata, appends to
 * `~/.gemini/state/workflow-traces/YYYY-MM.jsonl`, and deletes the temp file.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  emitWorkflowSpan,
  firstNonBlank,
  isEnabled as isWorkflowTraceEnabled,
  resolveTraceContext
} from "./workflow-trace.mjs";

export const CONTAINER_HOOK_TRACE_FILE = "/pi-traces/hook-events.jsonl";
const MAX_BRIDGE_BYTES = 512 * 1024;
const MAX_BRIDGE_LINES = 500;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const ALLOWED_OPS = new Set(["deny", "ask", "nudge", "inject", "converted", "spill", "compaction", "settle", "rewrite", "slow"]);
const ALLOWED_STATUSES = new Set(["ok", "blocked", "fail", "error"]);
const COMP_SAFE_RX = /^[a-zA-Z0-9._-]{1,48}$/;
const SENSITIVE_KEY_RX = /(?:^|[_-])(?:api[_-]?key|secret|token|password|passwd|access[_-]?key|private[_-]?key|authorization|cookie|credential)(?:$|[_-])/i;
const REDACT_PATTERNS = [
  [/\b(sk-[A-Za-z0-9_-]{16,})/g, "<redacted key>"],
  [/\b(gh[pousr]_[A-Za-z0-9]{16,})/g, "<redacted token>"],
  [/\b(glpat-[A-Za-z0-9_-]{16,})/g, "<redacted token>"],
  [/\b(xox[baprs]-[A-Za-z0-9-]{10,})/g, "<redacted token>"],
  [/\b(AKIA[0-9A-Z]{16})\b/g, "<redacted key id>"],
  [/\b(AIza[0-9A-Za-z_-]{20,})/g, "<redacted key>"],
  [/\b(pss_[A-Za-z0-9:_-]{16,})/g, "<redacted token>"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "<redacted jwt>"],
  [/\b((?:bearer|basic|token)\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1<redacted>"],
  [/\b([A-Za-z0-9_-]*(?:api[_-]?key|secret|token|password|passwd|access[_-]?key|private[_-]?key|cookie)["']?\s*[:=]\s*)["']?([^\s"',;}\]]{6,})["']?/gi, "$1<redacted>"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):([^\s@]+)@/gi, "$1:<redacted>@"]
];

function redactStr(val, maxLen) {
  let out = String(val ?? "");
  for (const [rx, repl] of REDACT_PATTERNS) {
    out = out.replace(rx, repl);
  }
  out = out.replace(/\s+/g, " ").trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 3)}...` : out;
}

function sanitizeAttrs(rawAttrs) {
  const out = {};
  if (!rawAttrs || typeof rawAttrs !== "object" || Array.isArray(rawAttrs)) {
    return out;
  }
  for (const [k, v] of Object.entries(rawAttrs).slice(0, 14)) {
    const key = redactStr(k, 48);
    if (!key) {
      continue;
    }
    if (SENSITIVE_KEY_RX.test(key) && v !== null && v !== "" && v !== false) {
      out[key] = "<redacted>";
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[key] = v;
    } else if (typeof v === "string") {
      out[key] = redactStr(v, 160);
    } else {
      out[key] = redactStr(JSON.stringify(v), 120);
    }
  }
  return out;
}

/**
 * Prepare a per-run empty file on the host to bind-mount into the container.
 * Returns `null` when tracing is disabled or file creation fails.
 */
export function prepareHookTraceBridge({ jobId = null, env = process.env } = {}) {
  if (!isWorkflowTraceEnabled(env)) {
    return null;
  }
  try {
    const dir = path.join(os.tmpdir(), "pi-companion", "hook-traces");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeJob = String(jobId || process.pid).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40);
    const hostFile = path.join(dir, `hook-${safeJob}-${crypto.randomBytes(4).toString("hex")}.jsonl`);
    const fd = fs.openSync(
      hostFile,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
      0o600
    );
    fs.closeSync(fd);
    return {
      hostFile,
      containerFile: CONTAINER_HOOK_TRACE_FILE,
      mount: `${hostFile}:${CONTAINER_HOOK_TRACE_FILE}:rw`,
      envEntry: `WORKFLOW_TRACE_FILE=${CONTAINER_HOOK_TRACE_FILE}`
    };
  } catch {
    return null;
  }
}

/**
 * Ingest hook spans written by the container, sanitizing & re-signing them
 * with host trace metadata, then remove the temporary file.
 */
export function flushHookTraceBridge(bridge, { jobId = null, cwd = "", env = process.env } = {}) {
  if (!bridge?.hostFile) {
    return 0;
  }
  let ingested = 0;
  try {
    if (!isWorkflowTraceEnabled(env)) {
      return 0;
    }
    const stat = fs.lstatSync(bridge.hostFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
      return 0;
    }
    const readLen = Math.min(stat.size, MAX_BRIDGE_BYTES);
    const fd = fs.openSync(bridge.hostFile, fs.constants.O_RDONLY | O_NOFOLLOW);
    let raw = "";
    try {
      const buf = Buffer.alloc(readLen);
      const n = fs.readSync(fd, buf, 0, readLen, 0);
      raw = buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    const hostTrace = resolveTraceContext(jobId, env);
    const repoFallback = firstNonBlank(cwd);
    const normalizedEnv = {
      ...env,
      WORKFLOW_EPIC: firstNonBlank(env?.WORKFLOW_TRACE_EPIC, env?.WORKFLOW_EPIC),
      WORKFLOW_TASK_ID: firstNonBlank(env?.WORKFLOW_TRACE_TASK_ID, env?.WORKFLOW_TASK_ID),
      WORKFLOW_REPO: firstNonBlank(env?.WORKFLOW_TRACE_REPO, env?.WORKFLOW_REPO, repoFallback)
    };

    const lines = raw.split("\n");
    for (const line of lines) {
      if (ingested >= MAX_BRIDGE_LINES) {
        break;
      }
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let rec;
      try {
        rec = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!rec || typeof rec !== "object") {
        continue;
      }
      const rawComp = String(rec.component ?? "hook.unknown").trim().replace(/^hook\./, "");
      const safeName = COMP_SAFE_RX.test(rawComp) ? rawComp : "unknown";
      const component = `hook.${safeName}`;

      const rawOp = String(rec.op ?? "nudge").trim();
      const op = ALLOWED_OPS.has(rawOp) ? rawOp : "nudge";

      const rawStatus = String(rec.status ?? (op === "deny" ? "blocked" : "ok")).trim();
      const status = ALLOWED_STATUSES.has(rawStatus) ? rawStatus : (op === "deny" ? "blocked" : "ok");

      const attrs = sanitizeAttrs(rec.attrs);
      if (jobId) {
        attrs.job_id = redactStr(jobId, 64);
      }
      attrs.sandbox = true;

      const emitted = emitWorkflowSpan({
        component,
        op,
        status,
        durationMs: Number.isFinite(Number(rec.duration_ms)) ? Math.max(0, Math.min(3_600_000, Math.round(Number(rec.duration_ms)))) : 0,
        traceId: hostTrace.traceId,
        parentSpanId: hostTrace.parentSpanId,
        runId: jobId ? `pi:${redactStr(jobId, 64)}` : "",
        repo: normalizedEnv.WORKFLOW_REPO,
        error: redactStr(rec.error ?? "", 200),
        env: normalizedEnv,
        trustTextMarkers: false,
        attrs
      });
      if (emitted) {
        ingested += 1;
      }
    }
  } catch {
    // Bridge ingestion must never break a pi run.
  } finally {
    try {
      fs.unlinkSync(bridge.hostFile);
    } catch {
      // Already cleaned up.
    }
  }
  return ingested;
}
