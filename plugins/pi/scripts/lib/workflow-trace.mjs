import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { redactSecrets, stripAnsi } from "./redact.mjs";

/**
 * Lightweight append-only JSONL span writer compatible with `agent-trace workflows`
 * (`~/.gemini/state/workflow-traces/YYYY-MM.jsonl`, schema v1).
 *
 * Disabled when `WORKFLOW_TRACE` is one of `0`, `false`, `off`, `no`
 * (case-insensitive). Errors while writing telemetry never fail an agent run.
 */

const MAX_LINE_BYTES = 3800;
const MAX_ERROR_LEN = 200;
const MAX_REPO_LEN = 240;
const MAX_ATTR_DEPTH = 2;
const MAX_ATTR_KEYS = 32;
const MAX_NESTED_KEYS = 24;
const MAX_LIST_ITEMS = 12;
const MAX_STR_LEN = 200;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const DISABLED_TRACE_VALUES = new Set(["0", "false", "off", "no"]);
const TEST_PATH_PREFIXES = ["/tmp/", "/var/folders/", "/private/tmp/"];
const EXTRA_TEST_PATH_PREFIX_RX = /^\/(?:tmp|var\/tmp|var\/folders|private\/tmp)\//;
const TEST_PATH_MARKER_RX = /(?:^|\/)pytest-of-[^/]+(?:\/|$)/;
const TEST_TMP_MARKER_RE = /(?:\/tmp\/tmp\.|\/tmp\/pytest|\/tmp\/wave\d+-drill|\/var\/folders\/|pytest-of-)/;
const EXTRA_TEST_ATTR_KEYS = ["cwd", "workdir", "repo", "repo_path", "epic_dir", "epic_root"];
const TEST_EPICS = new Set([
  "epic_demo",
  "demo",
  "ep-led",
  "ep-led2",
  "ep-fenced",
  "ep-bdd",
  "ep-yo",
  "sample_repo",
  "demo-ledger",
  "эпика `demo-ledger`",
  "wave13-drill",
  "test-epic"
]);
const TEST_EPIC_RX = /^(?:DRILL-|test[-_]|scen[-_])/i;
const SENSITIVE_KEY_RX = /(?:^|[_-])(?:api[_-]?key|secret|token|password|passwd|access[_-]?key|private[_-]?key|authorization|cookie|credential)(?:$|[_-])/i;
const EXTRA_REDACT_PATTERNS = [
  [/(?<![A-Za-z0-9])(ya29\.[A-Za-z0-9._-]{10,})/g, "<redacted token>"],
  [
    /([?&](?:key|api[_-]?key|access[_-]?token|auth|auth[_-]?token|token|secret|signature|sig|password|passwd)=)(?!<redacted\b)([^&#\s"']+)/gi,
    "$1<redacted>"
  ]
];

function safeString(value) {
  try {
    return value == null ? "" : String(value);
  } catch {
    return "";
  }
}

export function firstNonBlank(...candidates) {
  for (const cand of candidates) {
    const val = safeString(cand).trim();
    if (val) {
      return val;
    }
  }
  return "";
}

/**
 * Returns true unless `WORKFLOW_TRACE` is explicitly set to a disabled marker
 * (`0`, `false`, `off`, or `no`, case-insensitive).
 */
export function isEnabled(env = process.env) {
  const raw = safeString(env?.WORKFLOW_TRACE ?? "1").trim().toLowerCase();
  return !DISABLED_TRACE_VALUES.has(raw);
}

function defaultTraceDir() {
  return path.join(os.homedir(), ".gemini", "state", "workflow-traces");
}

function expandHome(rawPath) {
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function canonicalPath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    let cur = abs;
    const rest = [];
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      rest.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...rest);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function resolveTraceTarget(env = process.env) {
  const def = defaultTraceDir();
  const raw = safeString(env?.WORKFLOW_TRACE_DIR).trim();
  if (!raw) {
    return { dir: def, isCustom: false };
  }
  const dir = path.resolve(expandHome(raw));
  const isDefault = canonicalPath(dir) === canonicalPath(def);
  return { dir, isCustom: !isDefault };
}

function isExtraTestPath(value) {
  const p = safeString(value).trim();
  if (!p) {
    return false;
  }
  if (EXTRA_TEST_PATH_PREFIX_RX.test(p) || TEST_PATH_MARKER_RX.test(p)) {
    return true;
  }
  const tmp = safeString(os.tmpdir()).trim().replace(/\/+$/, "");
  if (tmp && tmp !== "/") {
    return p === tmp || p.startsWith(`${tmp}/`);
  }
  return false;
}

function hasExtraTestPathAttr(rawAttrs) {
  if (!rawAttrs || typeof rawAttrs !== "object" || Array.isArray(rawAttrs)) {
    return false;
  }
  for (const key of EXTRA_TEST_ATTR_KEYS) {
    if (isExtraTestPath(rawAttrs[key])) {
      return true;
    }
  }
  return false;
}

function isExtraTestEpic(epic) {
  const ep = safeString(epic).trim();
  if (!ep) {
    return false;
  }
  return TEST_EPICS.has(ep) || TEST_EPIC_RX.test(ep);
}

function randomSpanId() {
  return crypto.randomBytes(6).toString("hex");
}

function sliceText(value, maxLen) {
  const str = safeString(value);
  if (str.length <= maxLen) {
    return str;
  }
  let end = maxLen;
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return str.slice(0, end);
}

function safeJsonString(value) {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? safeString(value) : json;
  } catch {
    return safeString(value);
  }
}

function redactTraceText(value) {
  let out = stripAnsi(safeString(value));
  if (!out) {
    return "";
  }
  for (const [rx, repl] of EXTRA_REDACT_PATTERNS) {
    out = out.replace(rx, repl);
  }
  return redactSecrets(out);
}

function clipUtf8(str, maxBytes) {
  const value = safeString(str);
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(value.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0) {
    const code = value.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return value.slice(0, lo);
}

function sanitizeAttrValue(value, depth = 0) {
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    return sliceText(redactTraceText(value), MAX_STR_LEN);
  }
  if (depth >= MAX_ATTR_DEPTH) {
    return sliceText(redactTraceText(safeJsonString(value)), 120);
  }
  if (Array.isArray(value)) {
    const out = value.slice(0, MAX_LIST_ITEMS).map((item) => sanitizeAttrValue(item, depth + 1));
    if (value.length > MAX_LIST_ITEMS) {
      out.push(`...(+${value.length - MAX_LIST_ITEMS})`);
    }
    return out;
  }
  if (typeof value === "object") {
    return sanitizeAttrs(value, depth + 1);
  }
  return sliceText(redactTraceText(safeString(value)), MAX_STR_LEN);
}

function sanitizeAttrs(rawAttrs, depth = 0) {
  if (!rawAttrs || typeof rawAttrs !== "object" || Array.isArray(rawAttrs)) {
    return {};
  }
  const entries = Object.entries(rawAttrs);
  const maxKeys = depth === 0 ? MAX_ATTR_KEYS : MAX_NESTED_KEYS;
  const out = {};
  for (const [rawKey, val] of entries.slice(0, maxKeys)) {
    const key = sliceText(redactTraceText(rawKey), 64);
    if (!key || val === undefined) {
      continue;
    }
    if (SENSITIVE_KEY_RX.test(key) && val !== null && val !== "" && val !== false) {
      out[key] = "<redacted>";
    } else {
      out[key] = sanitizeAttrValue(val, depth);
    }
  }
  if (entries.length > maxKeys) {
    out._more_keys = entries.length - maxKeys;
  }
  return out;
}

function encodeRecord(rec) {
  let cur = rec;
  let line = `${JSON.stringify(cur)}\n`;
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES) {
    return { record: cur, line };
  }
  const origAttrs = cur.attrs && typeof cur.attrs === "object" && !Array.isArray(cur.attrs) ? cur.attrs : {};
  const compactAttrs = { _truncated: true };
  for (const [k, v] of Object.entries(origAttrs)) {
    const ck = clipUtf8(k, 48);
    if (!ck) {
      continue;
    }
    if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      compactAttrs[ck] = v;
    } else if (typeof v === "string") {
      compactAttrs[ck] = clipUtf8(v, 60);
    }
  }
  cur = {
    ...cur,
    error: clipUtf8(cur.error, 120),
    attrs: compactAttrs
  };
  line = `${JSON.stringify(cur)}\n`;
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES) {
    return { record: cur, line };
  }
  cur = {
    ...cur,
    trace_id: clipUtf8(cur.trace_id, 64),
    span_id: clipUtf8(cur.span_id, 64),
    parent_span_id: clipUtf8(cur.parent_span_id, 64),
    component: clipUtf8(cur.component, 64),
    op: clipUtf8(cur.op, 64),
    status: clipUtf8(cur.status, 32),
    env: clipUtf8(cur.env, 16),
    session_id: clipUtf8(cur.session_id, 80),
    run_id: clipUtf8(cur.run_id, 80),
    epic: clipUtf8(cur.epic, 96),
    task_id: clipUtf8(cur.task_id, 64),
    repo: clipUtf8(cur.repo, MAX_REPO_LEN),
    model: clipUtf8(cur.model, 64),
    error: clipUtf8(cur.error, 64),
    attrs: { _truncated: true }
  };
  line = `${JSON.stringify(cur)}\n`;
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES) {
    return { record: cur, line };
  }
  cur = {
    v: 1,
    ts: safeString(cur.ts).slice(0, 32),
    trace_id: clipUtf8(cur.trace_id, 32),
    span_id: clipUtf8(cur.span_id, 32),
    parent_span_id: clipUtf8(cur.parent_span_id, 32),
    component: clipUtf8(cur.component, 32),
    op: clipUtf8(cur.op, 32),
    status: clipUtf8(cur.status || "ok", 16),
    duration_ms: cur.duration_ms,
    env: clipUtf8(cur.env, 16),
    env_explicit: Boolean(cur.env_explicit),
    attrs: { _truncated: true }
  };
  line = `${JSON.stringify(cur)}\n`;
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_BYTES) {
    return { record: cur, line };
  }
  return null;
}

function writeLineSafe(dir, filePath, payload) {
  try {
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return false;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return false;
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const createdStat = fs.lstatSync(dir);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      return false;
    }
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore chmod failures on filesystems that disallow it.
  }
  const flags = fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | O_NOFOLLOW;
  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return false;
    }
    const buf = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) {
        return false;
      }
      offset += written;
    }
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function resolveExplicitEnv(...candidates) {
  for (const cand of candidates) {
    const val = safeString(cand).trim().toLowerCase();
    if (val === "test" || val === "prod") {
      return val;
    }
  }
  return "";
}

export function resolveEnvInfo({
  explicit = "",
  traceEnv = "",
  epic = "",
  repo = "",
  error = "",
  attrs = null,
  cwd = undefined,
  trustTextMarkers = true,
  env = process.env
} = {}) {
  const raw = resolveExplicitEnv(explicit, traceEnv, env?.WORKFLOW_TRACE_ENV);
  if (raw) {
    return { env: raw, envExplicit: true };
  }
  if (env?.PYTEST_CURRENT_TEST || env?.UNITTEST_RUNNING || env?.NODE_TEST_CONTEXT) {
    return { env: "test", envExplicit: false };
  }
  const cleanRepo = safeString(repo);
  if (cleanRepo && TEST_PATH_PREFIXES.some((prefix) => cleanRepo.startsWith(prefix))) {
    return { env: "test", envExplicit: false };
  }
  const cleanEpic = safeString(epic).trim();
  if (cleanEpic && (TEST_EPICS.has(cleanEpic) || cleanEpic.startsWith("DRILL-"))) {
    return { env: "test", envExplicit: false };
  }
  if (!cleanEpic && trustTextMarkers) {
    const cleanError = safeString(error);
    if (cleanError && TEST_TMP_MARKER_RE.test(cleanError)) {
      return { env: "test", envExplicit: false };
    }
    if (attrs && typeof attrs === "object" && !Array.isArray(attrs)) {
      for (const key of ["target", "path", "cwd", "repo", "workdir", "epic_dir"]) {
        const val = attrs[key];
        if (typeof val === "string" && TEST_TMP_MARKER_RE.test(val)) {
          return { env: "test", envExplicit: false };
        }
      }
    }
  }
  let effectiveCwd = "";
  if (cwd !== undefined && cwd !== null) {
    effectiveCwd = safeString(cwd);
  } else {
    try {
      effectiveCwd = process.cwd();
    } catch {
      effectiveCwd = "";
    }
  }
  if (effectiveCwd && TEST_PATH_PREFIXES.some((prefix) => effectiveCwd.startsWith(prefix))) {
    return { env: "test", envExplicit: false };
  }
  return { env: "prod", envExplicit: false };
}

export function detectEnv(options = {}) {
  return resolveEnvInfo(options).env;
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
  trustTextMarkers = true,
  env = process.env
} = {}) {
  try {
    if (!isEnabled(env) || !component || !op) {
      return null;
    }
    const now = new Date();
    const month = now.toISOString().slice(0, 7);
    const rawError = safeString(error);
    const rawEpic = firstNonBlank(epic, env?.WORKFLOW_TRACE_EPIC, env?.WORKFLOW_EPIC);
    const rawTaskId = firstNonBlank(taskId, env?.WORKFLOW_TRACE_TASK_ID, env?.WORKFLOW_TASK_ID);
    const rawRepo = firstNonBlank(repo, env?.WORKFLOW_TRACE_REPO, env?.WORKFLOW_REPO);
    const rawAttrs = attrs && typeof attrs === "object" && !Array.isArray(attrs) ? attrs : {};
    const cleanError = sliceText(redactTraceText(rawError), MAX_ERROR_LEN);
    const resolvedEpic = sliceText(redactTraceText(rawEpic), 96);
    const resolvedTaskId = sliceText(redactTraceText(rawTaskId), 64);
    const resolvedRepo = sliceText(redactTraceText(rawRepo), MAX_REPO_LEN);
    const safeAttrs = sanitizeAttrs(rawAttrs);
    const envInfo = resolveEnvInfo({
      traceEnv,
      epic: rawEpic,
      repo: rawRepo,
      error: rawError,
      attrs: rawAttrs,
      trustTextMarkers,
      env
    });
    const rawNodeEnv = safeString(env?.NODE_ENV).trim().toLowerCase();
    const extraTestLeak =
      !envInfo.envExplicit
      && (
        rawNodeEnv === "test"
        || isExtraTestPath(rawRepo)
        || isExtraTestEpic(rawEpic)
        || (trustTextMarkers && hasExtraTestPathAttr(rawAttrs))
      );
    const resolvedEnv = extraTestLeak ? "test" : envInfo.env;
    const target = resolveTraceTarget(env);
    if (resolvedEnv === "test" && !target.isCustom) {
      return null;
    }
    const rawPiJobId = safeString(env?.PI_JOB_ID).trim();
    const rawSessionId =
      safeString(sessionId).trim()
      || safeString(env?.WORKFLOW_SESSION_ID).trim()
      || (safeString(env?.ANTIGRAVITY_CONVERSATION_ID).trim() ? `agy:${safeString(env.ANTIGRAVITY_CONVERSATION_ID).trim()}` : "")
      || (rawPiJobId ? (rawPiJobId.includes(":") ? rawPiJobId : `pi:${rawPiJobId}`) : "");
    const resolvedSessionId = sliceText(redactTraceText(rawSessionId), 80);
    const attrJobId = safeString(rawAttrs?.job_id || rawAttrs?.pi_job_id).trim();
    const rawRunId =
      safeString(runId).trim()
      || (attrJobId ? (attrJobId.includes(":") ? attrJobId : `pi:${attrJobId}`) : "")
      || resolvedSessionId;
    const resolvedRunId = sliceText(redactTraceText(rawRunId), 80);
    const record = {
      v: 1,
      ts: now.toISOString(),
      trace_id: sliceText(redactTraceText(safeString(traceId).trim() || defaultTraceId(null, env)), 64),
      span_id: safeString(spanId).trim() || randomSpanId(),
      parent_span_id: sliceText(redactTraceText(safeString(parentSpanId).trim() || safeString(env?.WORKFLOW_PARENT_SPAN_ID).trim()), 64),
      component: safeString(component),
      op: safeString(op),
      status: safeString(status),
      duration_ms: Math.max(0, Math.round(Number(durationMs) || 0)),
      env: resolvedEnv,
      env_explicit: envInfo.envExplicit,
      session_id: resolvedSessionId || resolvedRunId,
      run_id: resolvedRunId,
      epic: resolvedEpic,
      task_id: resolvedTaskId,
      repo: resolvedRepo,
      model: safeString(model),
      error: cleanError,
      attrs: safeAttrs
    };
    const encoded = encodeRecord(record);
    if (!encoded) {
      return null;
    }
    if (!writeLineSafe(target.dir, path.join(target.dir, `${month}.jsonl`), encoded.line)) {
      return null;
    }
    return encoded.record;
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
