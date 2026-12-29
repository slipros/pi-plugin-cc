import assert from "node:assert/strict";
import test from "node:test";

import { summarizeAgentWork } from "../plugins/pi/scripts/lib/agent-work.mjs";
import {
  READ_ONLY_TOOLS,
  applyPiEvent,
  buildPiArgs,
  createTurnState,
  mergeRecoveredRun,
  recoveryDecision,
  truncationRetryLimit,
  wasTruncated
} from "../plugins/pi/scripts/lib/pi.mjs";

test("a bare run only asks for non-interactive json output", () => {
  assert.deepEqual(buildPiArgs(), ["--print", "--mode", "json"]);
});

test("model, provider and thinking map onto pi flags", () => {
  const args = buildPiArgs({ model: "opencode-go/glm-5.2", provider: "opencode-go", thinking: "high" });
  assert.deepEqual(args, [
    "--print",
    "--mode",
    "json",
    "--provider",
    "opencode-go",
    "--model",
    "opencode-go/glm-5.2",
    "--thinking",
    "high"
  ]);
});

test("system prompt and appends are passed separately", () => {
  const args = buildPiArgs({ systemPrompt: "base", appends: ["extra one", "extra two"] });
  assert.deepEqual(args.slice(3), [
    "--system-prompt",
    "base",
    "--append-system-prompt",
    "extra one",
    "--append-system-prompt",
    "extra two"
  ]);
});

test("read-only runs restrict pi to the safe tool set", () => {
  const args = buildPiArgs({ readOnly: true });
  assert.deepEqual(args.slice(3), ["--tools", READ_ONLY_TOOLS.join(",")]);
});

test("the read-only set reads and searches without mutation or removed LSP tools", () => {
  for (const tool of ["read", "grep", "find", "ls"]) {
    assert.ok(READ_ONLY_TOOLS.includes(tool), `${tool} belongs to a look-but-do-not-touch run`);
  }
  for (const tool of ["bash", "edit", "write", "lsp_definition", "lsp_references", "lsp_diagnostics"]) {
    assert.ok(!READ_ONLY_TOOLS.includes(tool), `${tool} must not be in the read-only default set`);
  }
});

test("an explicit tool list overrides the read-only default", () => {
  const args = buildPiArgs({ readOnly: true, tools: ["read", "bash"] });
  assert.deepEqual(args.slice(3), ["--tools", "read,bash"]);
});

test("rpc mode swaps the one-shot flags for a live channel", () => {
  assert.deepEqual(buildPiArgs({ mode: "rpc" }), ["--mode", "rpc"]);
  assert.deepEqual(buildPiArgs({ mode: "rpc", model: "glm-5.2" }), ["--mode", "rpc", "--model", "glm-5.2"]);
});

test("extensions and skills are passed through, repeatably", () => {
  const args = buildPiArgs({
    extensions: ["npm:pi-mcp-adapter", "./local-ext.ts"],
    skills: ["./skills/db"],
    noExtensions: true
  });
  assert.deepEqual(args.slice(3), [
    "--no-extensions",
    "--extension",
    "npm:pi-mcp-adapter",
    "--extension",
    "./local-ext.ts",
    "--skill",
    "./skills/db"
  ]);
});

test("--no-tools overrides every other tool flag", () => {
  const args = buildPiArgs({ noTools: true, readOnly: true, tools: "read", excludeTools: "bash" });
  assert.deepEqual(args.slice(3), ["--no-tools"]);
});

test("--no-builtin-tools keeps extension tools alongside an allowlist", () => {
  const args = buildPiArgs({ noBuiltinTools: true, tools: "mcp" });
  assert.deepEqual(args.slice(3), ["--no-builtin-tools", "--tools", "mcp"]);
});

test("a session id resumes, and --no-session wins over it", () => {
  assert.deepEqual(buildPiArgs({ sessionId: "abc" }).slice(3), ["--session", "abc"]);
  assert.deepEqual(buildPiArgs({ sessionId: "abc", noSession: true }).slice(3), ["--no-session"]);
});

function drain(events) {
  const state = createTurnState();
  const progress = [];
  for (const event of events) {
    const update = applyPiEvent(state, event);
    if (update) {
      progress.push(update);
    }
  }
  return { state, progress };
}

test("the event stream yields the session id, tool calls and the final answer", () => {
  const { state, progress } = drain([
    { type: "session", id: "session-1", cwd: "/repo" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "tool_execution_start", toolName: "read", args: { path: "src/index.ts" } },
    { type: "tool_execution_end", toolName: "read", isError: false },
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "final answer" }],
        provider: "opencode-go",
        model: "glm-5.2",
        stopReason: "stop",
        usage: { input: 100, output: 20, cost: { total: 0.5 } }
      }
    },
    { type: "agent_end", messages: [] }
  ]);

  assert.equal(state.sessionId, "session-1");
  assert.deepEqual(state.toolCalls, ["read: src/index.ts"]);
  assert.deepEqual(state.assistantTexts, ["final answer"]);
  assert.equal(state.model, "opencode-go/glm-5.2");
  assert.equal(state.stopReason, "stop");
  assert.deepEqual(progress.at(-1), { phase: "finishing", message: "pi finished a run." });
});

test("only agent_settled ends the job — agent_end may be followed by a retry", () => {
  const afterEnd = drain([{ type: "agent_end", willRetry: true }]);
  assert.equal(afterEnd.state.settled, false);
  assert.deepEqual(afterEnd.progress, [{ phase: "finishing", message: "pi will retry." }]);

  const afterSettle = drain([{ type: "agent_end", willRetry: false }, { type: "agent_settled" }]);
  assert.equal(afterSettle.state.settled, true);
});

test("queue updates are tracked and reported only when non-empty", () => {
  const { state, progress } = drain([
    { type: "queue_update", steering: ["focus on auth"], followUp: [] },
    { type: "queue_update", steering: [], followUp: [] }
  ]);
  assert.deepEqual(state.queue, { steering: [], followUp: [] }, "the last update wins");
  assert.deepEqual(progress, [{ phase: "working", message: "Queued: 1 steering, 0 follow-up." }]);
});

test("usage accumulates across assistant messages", () => {
  const { state } = drain([
    {
      type: "message_end",
      message: { role: "assistant", content: [], usage: { input: 10, output: 1, cost: { total: 0.1 } } }
    },
    {
      type: "message_end",
      message: { role: "assistant", content: [], usage: { input: 5, output: 2, cost: { total: 0.2 } } }
    }
  ]);
  assert.equal(state.usage.input, 15);
  assert.equal(state.usage.output, 3);
  assert.ok(Math.abs(state.usage.cost - 0.3) < 1e-9);
});

test("user messages never overwrite the assistant answer", () => {
  const { state } = drain([
    { type: "message_end", message: { role: "user", content: [{ type: "text", text: "the prompt" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "the answer" }] } }
  ]);
  assert.deepEqual(state.assistantTexts, ["the answer"]);
});

test("tool errors and stream errors are recorded", () => {
  const { state } = drain([
    { type: "tool_execution_end", toolName: "bash", isError: true },
    { type: "error", message: "provider rejected the request" }
  ]);
  assert.equal(state.toolErrors, 1);
  assert.deepEqual(state.errors, ["provider rejected the request"]);
});

test("unknown or malformed events are ignored", () => {
  const { state, progress } = drain([{ type: "something_new" }, null, "not an object"]);
  assert.deepEqual(progress, []);
  assert.equal(state.settled, false);
});

test("an empty tool list means no restriction, not an empty flag value", () => {
  const args = buildPiArgs({ tools: [], excludeTools: [] });
  assert.deepEqual(args, ["--print", "--mode", "json"]);
});

test("excluded tools are passed as one comma separated list", () => {
  const args = buildPiArgs({ excludeTools: ["ask_question", "bash"] });
  assert.deepEqual(args.slice(3), ["--exclude-tools", "ask_question,bash"]);
});

test("timings split a run into model time and tool time, counting overlaps once", async () => {
  const { applyPiEvent, createTurnState, summarizeTiming } = await import("../plugins/pi/scripts/lib/pi.mjs");
  const state = createTurnState();
  const at = (ms, event) => applyPiEvent(state, event, ms);

  at(1000, { type: "agent_start" });
  // Two tools running at once: the run waits 3s for them, not 5s.
  at(2000, { type: "tool_execution_start", toolCallId: "a", toolName: "lsp_references" });
  at(2500, { type: "tool_execution_start", toolCallId: "b", toolName: "lsp_definition" });
  at(4500, { type: "tool_execution_end", toolCallId: "b" });
  at(5000, { type: "tool_execution_end", toolCallId: "a" });
  at(6000, { type: "agent_settled" });

  const timing = summarizeTiming(state.timing);
  assert.equal(timing.spanMs, 5000);
  assert.equal(timing.toolMs, 3000, "2000-5000 covered once, not 3000+2000");
  assert.equal(timing.modelMs, 2000, "the rest of the span is waiting on the model");
});

test("a tool left open when the run ends does not swallow the run", async () => {
  const { applyPiEvent, createTurnState, summarizeTiming } = await import("../plugins/pi/scripts/lib/pi.mjs");
  const state = createTurnState();
  applyPiEvent(state, { type: "agent_start" }, 0);
  applyPiEvent(state, { type: "tool_execution_start", toolCallId: "x", toolName: "bash" }, 1000);
  applyPiEvent(state, { type: "agent_settled" }, 9000);

  const timing = summarizeTiming(state.timing);
  assert.equal(timing.toolMs, 0);
  assert.equal(timing.modelMs, 9000);
});

// A run whose last answer hit the output ceiling has not finished: the truncated
// answer lost its tool call, and the work stopped mid-sentence. The run
// continues itself from the session rather than waiting to be noticed.
test("only a truncation on the LAST answer asks for a continuation", () => {
  assert.equal(wasTruncated({ proxyStats: { lastFinishReason: "length" } }), true);
  // Cut off earlier in the run: cost tokens and a retry, then finished normally.
  assert.equal(wasTruncated({ proxyStats: { lastFinishReason: "tool_calls", truncated: 2 } }), false);
  assert.equal(wasTruncated({ proxyStats: { lastFinishReason: "stop" } }), false);
  assert.equal(wasTruncated({ proxyStats: null }), false, "no telemetry is not a truncation");
  assert.equal(wasTruncated({}), false);
});

test("the retry limit is bounded, and a bad value does not disable it silently", () => {
  assert.equal(truncationRetryLimit({}), 10, "default");
  assert.equal(truncationRetryLimit({ PI_TRUNCATION_RETRIES: "0" }), 0, "off is a valid choice");
  assert.equal(truncationRetryLimit({ PI_TRUNCATION_RETRIES: "5" }), 5);
  assert.equal(truncationRetryLimit({ PI_TRUNCATION_RETRIES: "nonsense" }), 10, "garbage falls back, not to zero");
  assert.equal(truncationRetryLimit({ PI_TRUNCATION_RETRIES: "-3" }), 10, "negative is not 'never'");
});

test("a recovered run is journalled as one job, not as the last leg alone", () => {
  const first = {
    text: "", sessionId: "s1", usage: { input: 100, output: 16384 }, turns: 13,
    toolCalls: ["read"], toolErrors: 700, peakContext: 170_000, thinkingChars: 10,
    slotWaitMs: 5, timing: { spanMs: 1000, modelMs: 950, toolMs: 50 }, errors: ["cut off"],
    proxyStats: { lastFinishReason: "length" }
  };
  const next = {
    text: "СТАТУС\ncommit: abc1234", sessionId: "s1", usage: { input: 40, output: 900 }, turns: 4,
    toolCalls: ["edit"], toolErrors: 0, peakContext: 180_000, thinkingChars: 3,
    slotWaitMs: 2, timing: { spanMs: 300, modelMs: 280, toolMs: 20 }, errors: [],
    proxyStats: { lastFinishReason: "stop" }
  };
  const merged = mergeRecoveredRun(first, next);

  assert.equal(
    merged.text,
    "СТАТУС\ncommit: abc1234",
    "первая половина пуста — склеивать нечего, остаётся ответ прохода восстановления"
  );
  assert.deepEqual(merged.usage, { input: 140, output: 17284 }, "a recovery pass costs real tokens");
  assert.equal(merged.turns, 17);
  assert.deepEqual(merged.toolCalls, ["read", "edit"]);
  assert.equal(merged.toolErrors, 700);
  assert.equal(merged.peakContext, 180_000, "peaks are maxima, not sums");
  // Форма — та, что реально возвращает summarizeTiming: spanMs/modelMs/toolMs.
  assert.deepEqual(merged.timing, { spanMs: 1300, modelMs: 1230, toolMs: 70 });
  assert.equal(merged.slotWaitMs, 7);
  assert.deepEqual(merged.errors, ["cut off"], "the reason it had to recover is not lost");
  assert.equal(merged.recoveredTruncations, 1);
  assert.equal(merged.proxyStats.lastFinishReason, "stop", "the verdict is about the final answer");

  // Two recoveries in a row keep counting.
  assert.equal(mergeRecoveredRun(merged, next).recoveredTruncations, 2);
});

// The allowance is on CONSECUTIVE truncations, not on the run as a whole: a run
// works for hours, and a truncation it recovered from an hour ago says nothing
// about whether it is stuck now.
test("a completed answer restores the full allowance", () => {
  assert.equal(recoveryDecision({ stopReason: "stop", consecutive: 9, consecutiveLimit: 10 }), "reset");
  assert.equal(recoveryDecision({ stopReason: "tool_calls", consecutive: 3, consecutiveLimit: 10 }), "reset");
});

test("consecutive truncations are continued until the allowance runs out", () => {
  assert.equal(recoveryDecision({ stopReason: "length", consecutive: 0, consecutiveLimit: 10 }), "recover");
  assert.equal(recoveryDecision({ stopReason: "length", consecutive: 9, consecutiveLimit: 10 }), "recover");
  assert.equal(recoveryDecision({ stopReason: "length", consecutive: 10, consecutiveLimit: 10 }), "stop",
    "ten in a row means stuck, not unlucky");
});

test("nothing else caps recoveries — the run's timeout and budget do", () => {
  // A model that breaks every other turn keeps its allowance refreshed by the
  // good answers in between, and that is intentional: it is making progress,
  // and it pays for the breakage out of the same budget as everything else.
  assert.equal(recoveryDecision({ stopReason: "length", consecutive: 0, consecutiveLimit: 10 }), "recover");
});

test("a run already ending is never continued", () => {
  assert.equal(
    recoveryDecision({ stopReason: "length", consecutive: 0, consecutiveLimit: 10, blocked: true }),
    "stop",
    "cancelled, over budget or shutting down"
  );
});

test("turning recovery off leaves nothing to continue", () => {
  assert.equal(recoveryDecision({ stopReason: "length", consecutive: 0, consecutiveLimit: 0 }), "stop");
});

test("the event stream counts the lines the run read and wrote", () => {
  const { state } = drain([
    { type: "session", id: "session-1", cwd: "/repo" },
    { type: "turn_start" },
    { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "src/a.ts" } },
    { type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: "one\ntwo\nthree\n" },
    {
      type: "tool_execution_start",
      toolCallId: "t2",
      toolName: "edit",
      args: { path: "src/a.ts", old_string: "one", new_string: "ONE\nplus" }
    },
    { type: "tool_execution_end", toolCallId: "t2", toolName: "edit", result: "ok" }
  ]);

  const work = summarizeAgentWork(state.agentWork);
  assert.equal(work.linesRead, 3);
  assert.equal(work.linesWritten, 2);
  assert.equal(work.linesReplaced, 1);
  assert.equal(work.filesRead, 1);
  assert.equal(work.filesWritten, 1);
});

test("a result event without its tool name is still attributed to the call that opened it", () => {
  // pi versions differ in what they echo back on the end event; the file the
  // read was about is only certain from the start event.
  const { state } = drain([
    { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "src/a.ts" } },
    { type: "tool_execution_end", toolCallId: "t1", result: "a\nb\n" }
  ]);

  const work = summarizeAgentWork(state.agentWork);
  assert.equal(work.linesRead, 2);
  assert.equal(work.filesRead, 1);
});

async function withFakeDockerEnv(scriptBody, fn) {
  const { default: fs } = await import("node:fs");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fake-docker-"));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const dockerPath = path.join(binDir, "docker");
  const logPath = path.join(dir, "docker.jsonl");
  fs.writeFileSync(dockerPath, `#!/usr/bin/env node\n${scriptBody}`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  const prevLog = process.env.FAKE_DOCKER_LOG;
  const prevTrace = process.env.WORKFLOW_TRACE;
  const prevSettle = process.env.PI_PROXY_SETTLE_MS;
  process.env.PATH = `${binDir}:${prevPath ?? ""}`;
  process.env.FAKE_DOCKER_LOG = logPath;
  process.env.WORKFLOW_TRACE = "0";
  process.env.PI_PROXY_SETTLE_MS = "0";
  const readLog = () =>
    fs.existsSync(logPath)
      ? fs
          .readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  try {
    return await fn({ dir, binDir, logPath, readLog });
  } finally {
    process.env.PATH = prevPath;
    if (prevLog === undefined) delete process.env.FAKE_DOCKER_LOG;
    else process.env.FAKE_DOCKER_LOG = prevLog;
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    if (prevSettle === undefined) delete process.env.PI_PROXY_SETTLE_MS;
    else process.env.PI_PROXY_SETTLE_MS = prevSettle;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const FAKE_DOCKER_COMMON = `
const fs = require("node:fs");
const args = process.argv.slice(2);
const logFile = process.env.FAKE_DOCKER_LOG;
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify(args) + "\\n");
}
const mode = process.env.FAKE_DOCKER_MODE || "ok";
const stateFile = process.env.FAKE_DOCKER_STATE;
const load = () => (stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { containers: {}, networks: {}, runCount: 0 });
const save = (s) => { if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(s)); };
const parseLabels = (a) => {
  const out = {};
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === "--label" && a[i + 1]) {
      const idx = a[i + 1].indexOf("=");
      if (idx === -1) out[a[i + 1]] = "";
      else out[a[i + 1].slice(0, idx)] = a[i + 1].slice(idx + 1);
      i += 1;
    }
  }
  return out;
};
const fmtLabels = (l) => Object.entries(l || {}).map(([k, v]) => k + "=" + v).join(",");
const matchFilters = (l, a) => {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === "--filter" && a[i + 1]?.startsWith("label=")) {
      const spec = a[i + 1].slice(6);
      const idx = spec.indexOf("=");
      const k = idx === -1 ? spec : spec.slice(0, idx);
      const v = idx === -1 ? "" : spec.slice(idx + 1);
      if ((l || {})[k] !== v) return false;
    }
  }
  return true;
};
if (args[0] === "ps") {
  if (mode === "busy" && args.some((a) => a.includes("label=pi-plugin-cc-profile=") || a.includes("label=pi-plugin-cc-pool="))) {
    process.stdout.write("busy-container-1\\n");
    process.exit(0);
  }
  if (stateFile) {
    const s = load();
    const lines = Object.values(s.containers)
      .filter((c) => matchFilters(c.labels, args))
      .map((c) => args.includes("{{.Names}}\\t{{.Labels}}") ? c.name + "\\t" + fmtLabels(c.labels) : c.name + "\\t" + c.status + "\\t" + (c.image || "img") + "\\t" + fmtLabels(c.labels));
    process.stdout.write(lines.join("\\n"));
  }
  process.exit(0);
}
if (args[0] === "network" && args[1] === "inspect") {
  const s = load();
  const name = args.at(-1);
  const net = s.networks[name];
  if (!net) process.exit(1);
  if (args.includes("{{.Internal}}")) process.stdout.write(String(net.internal) + "\\n");
  else if (args.includes("{{json .Labels}}")) process.stdout.write(JSON.stringify(net.labels) + "\\n");
  else if (args.includes("{{json .Containers}}")) {
    const obj = {};
    for (const c of Object.values(s.containers)) {
      if ((c.networks || []).includes(name)) obj[c.name] = { Name: c.name };
    }
    process.stdout.write(JSON.stringify(obj) + "\\n");
  }
  process.exit(0);
}
if (args[0] === "network" && args[1] === "ls") {
  const s = load();
  const lines = Object.values(s.networks)
    .filter((n) => matchFilters(n.labels, args))
    .map((n) => n.name + "\\t" + fmtLabels(n.labels));
  process.stdout.write(lines.join("\\n"));
  process.exit(0);
}
if (args[0] === "network" && args[1] === "create") {
  const s = load();
  const name = args.at(-1);
  s.networks[name] = { name, internal: args.includes("--internal"), labels: parseLabels(args) };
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
  const s = load();
  const netName = args[4];
  const cname = args[5];
  if (s.containers[cname]) {
    s.containers[cname].networks = [...new Set([...(s.containers[cname].networks || []), netName])];
    save(s);
  }
  process.exit(0);
}
if (args[0] === "create") {
  if (mode === "relay-fail") {
    process.stderr.write("relay create failed");
    process.exit(1);
  }
  const s = load();
  const name = args[args.indexOf("--name") + 1];
  s.containers[name] = { name, status: "Created", image: "img", labels: parseLabels(args), networks: ["bridge"] };
  save(s);
  process.stdout.write(name + "\\n");
  process.exit(0);
}
if (args[0] === "start") {
  const s = load();
  if (s.containers[args[1]]) {
    s.containers[args[1]].status = "Up 1 second";
    save(s);
  }
  process.exit(0);
}
if (args[0] === "exec") process.exit(0);
if (args[0] === "inspect") {
  const s = load();
  const name = args.at(-1);
  const c = s.containers[name];
  if (!c) process.exit(1);
  if (args.includes("{{.State.Running}}")) process.stdout.write(/^Up\\b/i.test(c.status) + "\\n");
  else if (args.includes("{{json .Config.Labels}}")) process.stdout.write(JSON.stringify(c.labels) + "\\n");
  else if (args.includes("{{json .NetworkSettings.Networks}}")) {
    const obj = {};
    for (const n of c.networks || []) obj[n] = {};
    process.stdout.write(JSON.stringify(obj) + "\\n");
  }
  process.exit(0);
}
if (args[0] === "rm") {
  const s = load();
  delete s.containers[args.at(-1)];
  save(s);
  process.exit(0);
}
if (args[0] === "run") {
  const s = load();
  s.runCount = (s.runCount || 0) + 1;
  save(s);
  if (process.env.FAKE_DOCKER_READY_FILE) fs.writeFileSync(process.env.FAKE_DOCKER_READY_FILE, "ready");
  if (mode === "sleep") {
    setTimeout(() => process.exit(0), 10_000);
  } else if (mode === "run-fail") {
    process.stderr.write("container run boom");
    process.exit(1);
  } else if (mode === "truncate-once") {
    if (s.runCount === 1) {
      process.stdout.write(JSON.stringify({ type: "session", id: "sess-cont-1", cwd: "/workspace" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "partial" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ type: "session", id: "sess-cont-1", cwd: "/workspace" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    }
    process.exit(0);
  } else {
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    process.exit(0);
  }
}
`;

test("runPiTurn and runPiRpcTurn do not open egress proxy while waiting for busy slot or on timeout, and leak zero signal listeners", async () => {
  const { runPiTurn } = await import("../plugins/pi/scripts/lib/pi.mjs");
  const { runPiRpcTurn } = await import("../plugins/pi/scripts/lib/rpc.mjs");

  const sigTermBefore = process.listenerCount("SIGTERM");
  const sigIntBefore = process.listenerCount("SIGINT");

  await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ readLog }) => {
    const prevMode = process.env.FAKE_DOCKER_MODE;
    process.env.FAKE_DOCKER_MODE = "busy";
    const sandbox = {
      mode: "docker",
      profileName: "busy-test-profile",
      maxConcurrent: 1,
      auth: false,
      egress: { enabled: true, allow: ["pypi.org"] }
    };
    try {
      await assert.rejects(
        runPiTurn({ cwd: process.cwd(), prompt: "hi", sandbox, jobId: "slot-busy-json", timeoutMs: 120 }),
        /all of them are busy/i
      );
      await assert.rejects(
        runPiRpcTurn({ cwd: process.cwd(), prompt: "hi", sandbox, jobId: "slot-busy-rpc", timeoutMs: 120 }),
        /all of them are busy/i
      );
      const calls = readLog();
      assert.equal(calls.some((a) => a[0] === "network" && a[1] === "create"), false, "no pi-egress-* network created while waiting");
      assert.equal(calls.some((a) => a[0] === "create"), false, "no egress relay created while waiting");
    } finally {
      if (prevMode === undefined) delete process.env.FAKE_DOCKER_MODE;
      else process.env.FAKE_DOCKER_MODE = prevMode;
    }
  });

  assert.equal(process.listenerCount("SIGTERM"), sigTermBefore, "SIGTERM listeners cleaned up");
  assert.equal(process.listenerCount("SIGINT"), sigIntBefore, "SIGINT listeners cleaned up");
});

test("runPiTurn and runPiRpcTurn clean up egress network/relay and slot on partial failure after slot capture", async () => {
  const { default: fs } = await import("node:fs");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const { runPiTurn } = await import("../plugins/pi/scripts/lib/pi.mjs");
  const { runPiRpcTurn } = await import("../plugins/pi/scripts/lib/rpc.mjs");

  for (const [label, runner] of [
    ["json", runPiTurn],
    ["rpc", runPiRpcTurn]
  ]) {
    await withFakeDockerEnv(FAKE_DOCKER_OK_RUN, async ({ dir }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const prevState = process.env.FAKE_DOCKER_STATE;
      const prevMode = process.env.FAKE_DOCKER_MODE;
      const profileName = `partial-${label}-${Date.now()}`;
      const sandbox = {
        mode: "docker",
        profileName,
        maxConcurrent: 1,
        auth: false,
        egress: { enabled: true, allow: ["pypi.org"] }
      };
      process.env.FAKE_DOCKER_STATE = stateFile;
      process.env.FAKE_DOCKER_MODE = "relay-fail";
      try {
        await assert.rejects(
          runner({
            cwd: process.cwd(),
            prompt: "hi",
            jobId: `partial-${label}`,
            timeoutMs: 2000,
            settleGraceMs: 50,
            sandbox
          }),
          /relay create failed/
        );
        const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(Object.keys(s.networks).length, 0, `${label}: network must be removed after relay failure`);
        assert.equal(Object.keys(s.containers).length, 0, `${label}: no relay container leaked`);
        const slotDir = path.join(os.tmpdir(), "pi-companion", "slots");
        const remainingSlots = fs.existsSync(slotDir)
          ? fs.readdirSync(slotDir).filter((f) => f.includes(profileName))
          : [];
        assert.equal(remainingSlots.length, 0, `${label}: slot reservation must be released`);

        // Next waiting job can acquire the released slot immediately.
        process.env.FAKE_DOCKER_MODE = "ok";
        const nextRes = await runner({
          cwd: process.cwd(),
          prompt: "next",
          jobId: `partial-next-${label}`,
          timeoutMs: 2000,
          settleGraceMs: 50,
          sandbox
        });
        assert.equal(nextRes.exitStatus, 0, `${label}: next job must acquire released slot after relay failure`);
      } finally {
        if (prevState === undefined) delete process.env.FAKE_DOCKER_STATE;
        else process.env.FAKE_DOCKER_STATE = prevState;
        if (prevMode === undefined) delete process.env.FAKE_DOCKER_MODE;
        else process.env.FAKE_DOCKER_MODE = prevMode;
      }
    });
  }
});

test("runPiTurn rebuilds withEgressProxy on continuation passes and cleans up each pass once", async () => {
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { runPiTurn } = await import("../plugins/pi/scripts/lib/pi.mjs");

  await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, readLog }) => {
    const stateFile = path.join(dir, "docker-state.json");
    const prevState = process.env.FAKE_DOCKER_STATE;
    const prevMode = process.env.FAKE_DOCKER_MODE;
    process.env.FAKE_DOCKER_STATE = stateFile;
    process.env.FAKE_DOCKER_MODE = "truncate-once";
    try {
      const result = await runPiTurn({
        cwd: process.cwd(),
        prompt: "start",
        jobId: "cont-egress",
        timeoutMs: 5000,
        sandbox: {
          mode: "docker",
          profileName: `cont-${Date.now()}`,
          maxConcurrent: 1,
          auth: false,
          egress: { enabled: true, allow: ["pypi.org"] }
        }
      });
      assert.equal(result.recoveredTruncations, 1);
      const calls = readLog();
      const createdNets = calls.filter((a) => a[0] === "network" && a[1] === "create").map((a) => a.at(-1));
      const removedNets = calls.filter((a) => a[0] === "network" && a[1] === "rm").map((a) => a[2]);
      const runCalls = calls.filter((a) => a[0] === "run");
      assert.equal(createdNets.length, 2);
      assert.deepEqual(removedNets, createdNets, "each pass cleans up its own network exactly once");
      assert.equal(runCalls.length, 2);
      assert.ok(runCalls[0].includes(createdNets[0]));
      assert.ok(runCalls[1].includes(createdNets[1]));
      assert.ok(runCalls[1].includes("HTTP_PROXY=http://egress-proxy:3128"));
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal(Object.keys(s.networks).length, 0);
      assert.equal(Object.keys(s.containers).length, 0);
    } finally {
      if (prevState === undefined) delete process.env.FAKE_DOCKER_STATE;
      else process.env.FAKE_DOCKER_STATE = prevState;
      if (prevMode === undefined) delete process.env.FAKE_DOCKER_MODE;
      else process.env.FAKE_DOCKER_MODE = prevMode;
    }
  });
});

const SIGNAL_LISTEN_HOOK_SCRIPT = `
  import net from "node:net";
  const origListen = net.Server.prototype.listen;
  const ports = [];
  net.Server.prototype.listen = function (...args) {
    this.once("listening", () => {
      const p = this.address()?.port;
      if (p) ports.push(p);
    });
    return origListen.apply(this, args);
  };
`;

const SIGNAL_VERIFY_CLOSED_SCRIPT = `
  for (const port of ports) {
    await new Promise((resolve, reject) => {
      const sock = net.connect({ host: "127.0.0.1", port });
      sock.on("connect", () => {
        sock.destroy();
        reject(new Error("proxy listener still open on port " + port));
      });
      sock.on("error", () => resolve());
    });
  }
  process.stdout.write("PORTS_CLOSED=" + ports.length + "\\n");
  process.stderr.write(String(err?.message ?? err) + "\\n");
  process.exit(1);
`;

async function runSignalAfterStartCheck({ mod, fnName, sig }) {
  const { spawn } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");

  await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, binDir, logPath }) => {
    const fakeHome = path.join(dir, "home");
    const agentDir = path.join(fakeHome, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({
      anthropic: { type: "api_key", key: "sk-ant-test-key" }
    }));
    fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
      providers: {
        anthropic: { baseUrl: "http://127.0.0.1:1/anthropic", api: "anthropic-messages" }
      }
    }));
    const stateFile = path.join(dir, "state.json");
    const readyFile = path.join(dir, "ready");
    const script = `
      ${SIGNAL_LISTEN_HOOK_SCRIPT}
      const { ${fnName} } = await import(${JSON.stringify(path.resolve(`plugins/pi/scripts/lib/${mod}`))});
      try {
        await ${fnName}({
          cwd: process.cwd(),
          prompt: "run",
          jobId: "sig-run-${mod}-${sig}",
          model: "claude-sonnet-4-5",
          timeoutMs: 30000,
          sandbox: {
            mode: "docker",
            profileName: "sig-run-${mod}-${Date.now()}",
            maxConcurrent: 1,
            auth: true,
            provider: "anthropic",
            gitProxyHosts: { "forge.local": { upstream: "http://127.0.0.1:1", token: "tok-git-test" } },
            egress: { enabled: true, allow: ["pypi.org"] }
          }
        });
        process.exit(2);
      } catch (err) {
        ${SIGNAL_VERIFY_CLOSED_SCRIPT}
      }
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        HOME: fakeHome,
        PATH: `${binDir}:${process.env.PATH}`,
        FAKE_DOCKER_LOG: logPath,
        FAKE_DOCKER_STATE: stateFile,
        FAKE_DOCKER_READY_FILE: readyFile,
        FAKE_DOCKER_MODE: "sleep",
        WORKFLOW_TRACE: "0",
        PI_PROXY_SETTLE_MS: "0"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    await new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        if (fs.existsSync(readyFile)) {
          clearInterval(timer);
          resolve();
        }
      }, 25);
      child.on("close", (c) => {
        clearInterval(timer);
        reject(new Error(`${mod}/${sig} child exited early with ${c}: ${stderr}`));
      });
    });
    child.kill(sig);
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 1, `${mod}/${sig} after start must handle signal and exit 1 (got ${code})`);
    assert.match(stderr, new RegExp(`Received ${sig}`), `${mod}/${sig}: expected handled signal error`);
    assert.match(stdout, /PORTS_CLOSED=3\b/, `${mod}/${sig}: credentialProxy, gitProxy, and egressProxy listeners must close before exit`);
    const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(Object.keys(s.networks).length, 0, `${mod}/${sig}: pi-egress-* network must be cleaned`);
    assert.equal(Object.keys(s.containers).length, 0, `${mod}/${sig}: relay container must be cleaned`);
  });
}

test("SIGTERM/SIGINT during slot wait aborts immediately without opening egress, and after start cleans up relay + network", async () => {
  const { spawn } = await import("node:child_process");
  const { default: path } = await import("node:path");

  for (const sig of ["SIGTERM", "SIGINT"]) {
    // 1. Signal during busy slot wait (both pi.mjs and rpc.mjs).
    for (const [mod, fnName] of [
      ["pi.mjs", "runPiTurn"],
      ["rpc.mjs", "runPiRpcTurn"]
    ]) {
      await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ binDir, logPath, readLog }) => {
        const script = `
          import { ${fnName} } from "${path.resolve(`plugins/pi/scripts/lib/${mod}`)}";
          try {
            await ${fnName}({
              cwd: process.cwd(),
              prompt: "wait",
              jobId: "sig-wait-${sig}",
              timeoutMs: 30000,
              onProgress: (e) => { if (e.message?.includes("Waiting")) process.stdout.write("WAITING\\n"); },
              sandbox: { mode: "docker", profileName: "sig-wait-${Date.now()}", maxConcurrent: 1, auth: false, egress: { enabled: true, allow: ["pypi.org"] } }
            });
            process.exit(2);
          } catch (err) {
            process.stderr.write(String(err?.message ?? err) + "\\n");
            process.exit(1);
          }
        `;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH}`,
            FAKE_DOCKER_LOG: logPath,
            FAKE_DOCKER_MODE: "busy",
            WORKFLOW_TRACE: "0",
            PI_PROXY_SETTLE_MS: "0"
          },
          stdio: ["ignore", "pipe", "pipe"]
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        await new Promise((resolve, reject) => {
          child.stdout.on("data", (chunk) => {
            if (String(chunk).includes("WAITING")) resolve();
          });
          child.on("close", (code) => {
            reject(new Error(`${mod}/${sig} exited early (${code}) before waiting: ${stderr}`));
          });
        });
        const t0 = Date.now();
        child.kill(sig);
        const code = await new Promise((resolve) => child.on("close", resolve));
        assert.equal(code, 1, `${mod}/${sig} during wait must handle signal and exit 1 (got ${code})`);
        assert.match(stderr, new RegExp(`Received ${sig}`), `${mod}/${sig} must report handled signal`);
        assert.ok(Date.now() - t0 < 1500, `${mod}/${sig} must abort slot wait immediately`);
        const calls = readLog();
        assert.equal(calls.some((a) => a[0] === "network" && a[1] === "create"), false);
        assert.equal(calls.some((a) => a[0] === "create"), false);
      });
    }

    // 2. Signal after sandbox started -> closes credentialProxy + gitProxy listeners and removes relay + network.
    await runSignalAfterStartCheck({ mod: "pi.mjs", fnName: "runPiTurn", sig });
  }
});

test("pi-companion sandbox clean and cancel enforce pi-plugin-cc=1 labels and idempotency", async () => {
  const { spawnSync } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { updateJobRecord, listJobs, readJobFile, resolveJobFile } = await import("../plugins/pi/scripts/lib/state.mjs");

  const companion = path.resolve("plugins/pi/scripts/pi-companion.mjs");
  await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, binDir, logPath }) => {
    const dataDir = path.join(dir, "plugin-data");
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const stateFile = path.join(dir, "docker-state.json");
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      CLAUDE_PLUGIN_DATA: dataDir,
      FAKE_DOCKER_LOG: logPath,
      FAKE_DOCKER_STATE: stateFile,
      WORKFLOW_TRACE: "0"
    };
    const prevData = process.env.CLAUDE_PLUGIN_DATA;
    process.env.CLAUDE_PLUGIN_DATA = dataDir;
    try {
      updateJobRecord(ws, "job-live", { id: "job-live", status: "running", pid: process.pid, containerName: "sb-live", egressNetwork: "pi-egress-live", egressRelay: "relay-live" }, { createJobFile: true });
      updateJobRecord(ws, "job-cancel", { id: "job-cancel", status: "running", pid: 2_147_483_600, containerName: "sb-cancel", egressNetwork: "pi-egress-cancel", egressRelay: "relay-cancel", engine: "json" }, { createJobFile: true });
      fs.writeFileSync(stateFile, JSON.stringify({
        runCount: 0,
        networks: {
          "pi-egress-live": { name: "pi-egress-live", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-live" } },
          "pi-egress-orphan": { name: "pi-egress-orphan", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-dead" } },
          "pi-egress-cancel": { name: "pi-egress-cancel", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-cancel" } },
          "pi-egress-legacy": { name: "pi-egress-legacy", internal: true, labels: {} }
        },
        containers: {
          "sb-live": { name: "sb-live", status: "Up 10s", image: "img", labels: { "pi-plugin-cc": "1" }, networks: ["pi-egress-live"] },
          "relay-live": { name: "relay-live", status: "Up 10s", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-live" }, networks: ["bridge", "pi-egress-live"] },
          "sb-orphan": { name: "sb-orphan", status: "Exited (1) 5m ago", image: "img", labels: { "pi-plugin-cc": "1" }, networks: ["pi-egress-orphan"] },
          "relay-orphan": { name: "relay-orphan", status: "Up 5m", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-dead" }, networks: ["bridge", "pi-egress-orphan"] },
          "sb-cancel": { name: "sb-cancel", status: "Up 10s", image: "img", labels: { "pi-plugin-cc": "1" }, networks: ["pi-egress-cancel"] },
          "relay-cancel": { name: "relay-cancel", status: "Up 10s", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-cancel" }, networks: ["bridge", "pi-egress-cancel"] }
        }
      }));

      // 1. Cancel job-cancel: removes ONLY job-cancel's sandbox, relay, network; keeps job-live & orphan & legacy.
      const cancel1 = spawnSync(process.execPath, [companion, "cancel", "job-cancel", "--json"], { cwd: ws, env, encoding: "utf8" });
      assert.equal(cancel1.status, 0, cancel1.stderr);
      const cancel2 = spawnSync(process.execPath, [companion, "cancel", "job-cancel", "--json"], { cwd: ws, env, encoding: "utf8" });
      assert.equal(cancel2.status, 0, cancel2.stderr);

      const afterCancel = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal("sb-cancel" in afterCancel.containers, false);
      assert.equal("relay-cancel" in afterCancel.containers, false);
      assert.equal("pi-egress-cancel" in afterCancel.networks, false);
      assert.equal("sb-live" in afterCancel.containers, true);
      assert.equal("relay-live" in afterCancel.containers, true);
      assert.equal("pi-egress-live" in afterCancel.networks, true);
      assert.equal(listJobs(ws).find((j) => j.id === "job-cancel").status, "cancelled");
      assert.equal(readJobFile(resolveJobFile(ws, "job-cancel")).status, "cancelled");

      // 2. Sandbox clean (no --all): removes orphan sandbox/relay/network, keeps live & legacy.
      const clean = spawnSync(process.execPath, [companion, "sandbox", "clean", "--json"], { cwd: ws, env, encoding: "utf8" });
      assert.equal(clean.status, 0, clean.stderr);
      const cleanPayload = JSON.parse(clean.stdout);
      assert.deepEqual(cleanPayload.removed, ["sb-orphan"]);
      assert.deepEqual(cleanPayload.removedRelays, ["relay-orphan"]);
      assert.deepEqual(cleanPayload.removedNetworks, ["pi-egress-orphan"]);
      assert.deepEqual(cleanPayload.live, ["sb-live"]);
      assert.deepEqual(cleanPayload.keptRelays, ["relay-live"]);
      assert.deepEqual(cleanPayload.keptNetworks, ["pi-egress-live"]);

      const afterClean = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal("pi-egress-legacy" in afterClean.networks, true, "unlabeled legacy network untouched");
    } finally {
      if (prevData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
      else process.env.CLAUDE_PLUGIN_DATA = prevData;
    }
  });
});

const FAKE_DOCKER_OK_RUN = FAKE_DOCKER_COMMON.replace(
  'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");\n    process.exit(0);',
  `if (args.includes("rpc")) {
      const readline = require("node:readline");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const cmd = JSON.parse(line);
        if (cmd.type === "get_state") {
          process.stdout.write(JSON.stringify({ type: "response", command: "get_state", success: true, data: { sessionId: "sess-fake-rpc" } }) + "\\n");
        } else if (cmd.type === "prompt") {
          process.stdout.write(JSON.stringify({ type: "response", command: "prompt", success: true, id: cmd.id }) + "\\n");
          setTimeout(() => {
            process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
          }, Number(process.env.FAKE_DOCKER_DELAY_MS || 0));
        }
      });
      rl.on("close", () => process.exit(0));
    } else {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "session", id: "sess-fake-json", cwd: "/workspace" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
        process.exit(0);
      }, Number(process.env.FAKE_DOCKER_DELAY_MS || 0));
    }`
);

test("waiting on a busy slot delays openEgressProxy until slot is released, then creates and cleans labeled egress (json + rpc)", async () => {
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { awaitSandboxSlot, normalizeSandbox } = await import("../plugins/pi/scripts/lib/sandbox.mjs");
  const { runPiTurn } = await import("../plugins/pi/scripts/lib/pi.mjs");
  const { runPiRpcTurn } = await import("../plugins/pi/scripts/lib/rpc.mjs");

  for (const [label, runner] of [
    ["json", runPiTurn],
    ["rpc", runPiRpcTurn]
  ]) {
    await withFakeDockerEnv(FAKE_DOCKER_OK_RUN, async ({ dir, readLog }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const prevState = process.env.FAKE_DOCKER_STATE;
      process.env.FAKE_DOCKER_STATE = stateFile;
      const profileName = `wait-then-run-${label}-${Date.now()}`;
      const sandbox = {
        mode: "docker",
        profileName,
        maxConcurrent: 1,
        auth: false,
        egress: { enabled: true, allow: ["pypi.org"] }
      };
      const holder = await awaitSandboxSlot(normalizeSandbox(sandbox), { timeoutMs: 1000, pollMs: 10 });
      let sawWaiting = false;
      let callsAtWait = null;
      try {
        const turnPromise = runner({
          cwd: process.cwd(),
          prompt: "hello",
          jobId: `wait-free-${label}`,
          timeoutMs: 4000,
          settleGraceMs: 50,
          sandbox,
          onProgress: (ev) => {
            if (!sawWaiting && ev?.message?.includes("Waiting")) {
              sawWaiting = true;
              callsAtWait = readLog().length;
              // Assert no egress network or relay exists while waiting for the slot.
              const callsSoFar = readLog();
              assert.equal(callsSoFar.some((a) => a[0] === "network" && a[1] === "create"), false);
              assert.equal(callsSoFar.some((a) => a[0] === "create"), false);
              setTimeout(() => holder.release(), 40);
            }
          }
        });
        const result = await turnPromise;
        assert.equal(result.exitStatus, 0);
        assert.equal(sawWaiting, true, `${label}: expected slot-wait progress event`);
        const allCalls = readLog();
        const postWaitCalls = allCalls.slice(callsAtWait);
        const netCreate = postWaitCalls.find((a) => a[0] === "network" && a[1] === "create");
        const relayCreate = postWaitCalls.find((a) => a[0] === "create");
        assert.ok(netCreate, `${label}: network created only after slot release`);
        assert.ok(netCreate.includes("pi-plugin-cc=1"));
        assert.ok(netCreate.includes(`pi-plugin-cc-job=wait-free-${label}`));
        assert.ok(relayCreate, `${label}: relay created only after slot release`);
        assert.ok(relayCreate.includes("pi-plugin-cc=1"));
        assert.ok(relayCreate.includes(`pi-plugin-cc-job=wait-free-${label}`));
        const finalState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(Object.keys(finalState.networks).length, 0);
        assert.equal(Object.keys(finalState.containers).length, 0);
      } finally {
        holder.release();
        if (prevState === undefined) delete process.env.FAKE_DOCKER_STATE;
        else process.env.FAKE_DOCKER_STATE = prevState;
      }
    });
  }
});

test("partial failure on container start or resolveLaunch cleans egress/slot so next job succeeds (json + rpc)", async () => {
  const { default: fs } = await import("node:fs");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const { runPiTurn } = await import("../plugins/pi/scripts/lib/pi.mjs");
  const { runPiRpcTurn } = await import("../plugins/pi/scripts/lib/rpc.mjs");

  for (const [label, runner] of [
    ["json", runPiTurn],
    ["rpc", runPiRpcTurn]
  ]) {
    // 1. Container run failure (`run-fail`).
    await withFakeDockerEnv(FAKE_DOCKER_OK_RUN, async ({ dir }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const prevState = process.env.FAKE_DOCKER_STATE;
      const prevMode = process.env.FAKE_DOCKER_MODE;
      const profileName = `runfail-${label}-${Date.now()}`;
      const sandbox = {
        mode: "docker",
        profileName,
        maxConcurrent: 1,
        auth: false,
        egress: { enabled: true, allow: ["pypi.org"] }
      };
      process.env.FAKE_DOCKER_STATE = stateFile;
      process.env.FAKE_DOCKER_MODE = "run-fail";
      try {
        try {
          const res = await runner({
            cwd: process.cwd(),
            prompt: "hi",
            jobId: `runfail-${label}`,
            timeoutMs: 2000,
            settleGraceMs: 50,
            sandbox
          });
          assert.notEqual(res.exitStatus, 0);
        } catch {
          // Throwing or returning non-zero are both acceptable failure outcomes.
        }
        const sAfterFail = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(Object.keys(sAfterFail.networks).length, 0, `${label}: network cleaned on run-fail`);
        assert.equal(Object.keys(sAfterFail.containers).length, 0, `${label}: relay cleaned on run-fail`);

        // Next waiting job must be able to acquire the released slot immediately.
        process.env.FAKE_DOCKER_MODE = "ok";
        const nextRes = await runner({
          cwd: process.cwd(),
          prompt: "next",
          jobId: `runfail-next-${label}`,
          timeoutMs: 2000,
          settleGraceMs: 50,
          sandbox
        });
        assert.equal(nextRes.exitStatus, 0);
        const sAfterNext = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(Object.keys(sAfterNext.networks).length, 0);
        assert.equal(Object.keys(sAfterNext.containers).length, 0);
      } finally {
        if (prevState === undefined) delete process.env.FAKE_DOCKER_STATE;
        else process.env.FAKE_DOCKER_STATE = prevState;
        if (prevMode === undefined) delete process.env.FAKE_DOCKER_MODE;
        else process.env.FAKE_DOCKER_MODE = prevMode;
      }
    });

    // 2. Post-egress launch preparation failure inside resolveLaunch (after slot capture & egress open).
    await withFakeDockerEnv(FAKE_DOCKER_OK_RUN, async ({ dir, readLog }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const prevState = process.env.FAKE_DOCKER_STATE;
      const profileName = `launchfail-${label}-${Date.now()}`;
      process.env.FAKE_DOCKER_STATE = stateFile;
      try {
        await assert.rejects(
          runner({
            cwd: process.cwd(),
            prompt: "hi",
            jobId: `launchfail-${label}`,
            timeoutMs: 2000,
            settleGraceMs: 50,
            sandbox: {
              mode: "docker",
              profileName,
              maxConcurrent: 1,
              auth: false,
              args: ["--security-opt", "seccomp=/p.json", "orphan-val"],
              egress: { enabled: true, allow: ["pypi.org"] }
            }
          }),
          /has no flag in front of it/
        );
        const calls = readLog();
        assert.equal(calls.some((a) => a[0] === "network" && a[1] === "create"), true, `${label}: egress opened before resolveLaunch failure`);
        assert.equal(calls.some((a) => a[0] === "run"), false, `${label}: docker run must not execute when resolveLaunch fails`);
        const sAfterFail = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(Object.keys(sAfterFail.networks).length, 0, `${label}: network cleaned on resolveLaunch failure`);
        assert.equal(Object.keys(sAfterFail.containers).length, 0, `${label}: relay cleaned on resolveLaunch failure`);
        const slotDir = path.join(os.tmpdir(), "pi-companion", "slots");
        const remainingSlots = fs.existsSync(slotDir)
          ? fs.readdirSync(slotDir).filter((f) => f.includes(profileName))
          : [];
        assert.equal(remainingSlots.length, 0, `${label}: slot released on resolveLaunch failure`);

        // Next waiting job can acquire the released slot immediately.
        const nextRes = await runner({
          cwd: process.cwd(),
          prompt: "next",
          jobId: `launchfail-next-${label}`,
          timeoutMs: 2000,
          settleGraceMs: 50,
          sandbox: {
            mode: "docker",
            profileName,
            maxConcurrent: 1,
            auth: false,
            egress: { enabled: true, allow: ["pypi.org"] }
          }
        });
        assert.equal(nextRes.exitStatus, 0);
      } finally {
        if (prevState === undefined) delete process.env.FAKE_DOCKER_STATE;
        else process.env.FAKE_DOCKER_STATE = prevState;
      }
    });

    // 3. Post-egress resolveCredentialsMount failure (auth: true, missing provider in auth.json)
    // cleans egress + releases slot without leaking other provider secrets (@ФТ-11 @S-12).
    await withFakeDockerEnv(FAKE_DOCKER_OK_RUN, async ({ dir, readLog }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const fakeHome = path.join(dir, "fake-home");
      const agentDir = path.join(fakeHome, ".pi", "agent");
      const OTHER_SECRET = "sk-other-SECRET-LEAK-CHECK-999";
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "auth.json"),
        JSON.stringify({ other: { type: "api_key", key: OTHER_SECRET } })
      );
      const prevState = process.env.FAKE_DOCKER_STATE;
      const prevHome = process.env.HOME;
      const profileName = `authfail-${label}-${Date.now()}`;
      process.env.FAKE_DOCKER_STATE = stateFile;
      process.env.HOME = fakeHome;
      try {
        await assert.rejects(
          runner({
            cwd: process.cwd(),
            prompt: "hi",
            jobId: `authfail-${label}`,
            timeoutMs: 2000,
            settleGraceMs: 50,
            sandbox: {
              mode: "docker",
              profileName,
              agentDir: "volume",
              maxConcurrent: 1,
              auth: true,
              provider: "anthropic",
              egress: { enabled: true, allow: ["pypi.org"] }
            }
          }),
          (err) =>
            /no entry for provider "anthropic"/i.test(err.message) &&
            !err.message.includes(OTHER_SECRET)
        );
        const calls = readLog();
        assert.equal(calls.some((a) => a[0] === "network" && a[1] === "create"), true, `${label}: egress opened before auth slice failure`);
        assert.equal(calls.some((a) => a[0] === "run"), false, `${label}: docker run must not execute when auth slice fails`);
        const sAfterFail = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(Object.keys(sAfterFail.networks).length, 0, `${label}: network cleaned on auth slice failure`);
        assert.equal(Object.keys(sAfterFail.containers).length, 0, `${label}: relay cleaned on auth slice failure`);
        const slotDir = path.join(os.tmpdir(), "pi-companion", "slots");
        const remainingSlots = fs.existsSync(slotDir)
          ? fs.readdirSync(slotDir).filter((f) => f.includes(profileName))
          : [];
        assert.equal(remainingSlots.length, 0, `${label}: slot released on auth slice failure`);

        const nextRes = await runner({
          cwd: process.cwd(),
          prompt: "next",
          jobId: `authfail-next-${label}`,
          timeoutMs: 2000,
          settleGraceMs: 50,
          sandbox: {
            mode: "docker",
            profileName,
            maxConcurrent: 1,
            auth: false,
            egress: { enabled: true, allow: ["pypi.org"] }
          }
        });
        assert.equal(nextRes.exitStatus, 0, `${label}: next job must acquire released slot after auth slice failure`);
      } finally {
        if (prevState === undefined) delete process.env.FAKE_DOCKER_STATE;
        else process.env.FAKE_DOCKER_STATE = prevState;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
    });
  }
});

test("SIGTERM/SIGINT after sandbox started cleans up relay and network in rpc mode too", async () => {
  for (const sig of ["SIGTERM", "SIGINT"]) {
    await runSignalAfterStartCheck({ mod: "rpc.mjs", fnName: "runPiRpcTurn", sig });
  }
});

test("pi-companion sandbox clean preserves unlabeled relay and third-party network, and cancel fails closed on live state lock", async () => {
  const { spawnSync } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { resolveStateFile, updateJobRecord, readJobFile, resolveJobFile } = await import("../plugins/pi/scripts/lib/state.mjs");

  const companion = path.resolve("plugins/pi/scripts/pi-companion.mjs");
  await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, binDir, logPath }) => {
    const dataDir = path.join(dir, "plugin-data");
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const stateFile = path.join(dir, "docker-state.json");
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      CLAUDE_PLUGIN_DATA: dataDir,
      FAKE_DOCKER_LOG: logPath,
      FAKE_DOCKER_STATE: stateFile,
      WORKFLOW_TRACE: "0"
    };
    const prevData = process.env.CLAUDE_PLUGIN_DATA;
    process.env.CLAUDE_PLUGIN_DATA = dataDir;
    try {
      updateJobRecord(ws, "job-lock-cancel", { id: "job-lock-cancel", status: "running", pid: 2_147_483_600, containerName: "sb-lock", egressNetwork: "pi-egress-lock", egressRelay: "relay-lock", engine: "json" }, { createJobFile: true });
      fs.writeFileSync(stateFile, JSON.stringify({
        runCount: 0,
        networks: {
          "pi-egress-legacy": { name: "pi-egress-legacy", internal: true, labels: {} },
          "third-party-net": { name: "third-party-net", internal: false, labels: { app: "external" } },
          "pi-egress-orphan": { name: "pi-egress-orphan", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "dead" } }
        },
        containers: {
          "relay-unlabeled": { name: "relay-unlabeled", status: "Up 5m", image: "pi-egress-relay:latest", labels: {}, networks: ["pi-egress-legacy"] },
          "relay-orphan": { name: "relay-orphan", status: "Up 5m", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "dead" }, networks: ["bridge", "pi-egress-orphan"] }
        }
      }));

      // CLI sandbox clean --all leaves unlabeled relay & external network untouched.
      const cleanAll = spawnSync(process.execPath, [companion, "sandbox", "clean", "--all", "--json"], { cwd: ws, env, encoding: "utf8" });
      assert.equal(cleanAll.status, 0, cleanAll.stderr);
      const afterClean = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal("relay-orphan" in afterClean.containers, false);
      assert.equal("pi-egress-orphan" in afterClean.networks, false);
      assert.equal("relay-unlabeled" in afterClean.containers, true, "unlabeled relay must stay untouched");
      assert.equal("pi-egress-legacy" in afterClean.networks, true, "unlabeled pi-egress-* must stay untouched");
      assert.equal("third-party-net" in afterClean.networks, true, "external network must stay untouched");

      // cancel while live state lock is held must fail closed without overwriting state/jobFile.
      const lockPath = `${resolveStateFile(ws)}.lock`;
      fs.mkdirSync(lockPath);
      fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, nonce: "live-cancel-lock" }));
      try {
        const beforeState = fs.readFileSync(resolveStateFile(ws), "utf8");
        const beforeJob = fs.readFileSync(resolveJobFile(ws, "job-lock-cancel"), "utf8");
        const lockedCancel = spawnSync(process.execPath, [companion, "cancel", "job-lock-cancel", "--json"], { cwd: ws, env, encoding: "utf8" });
        assert.notEqual(lockedCancel.status, 0, "cancelJob must fail closed on StateLockTimeoutError");
        assert.equal(fs.readFileSync(resolveStateFile(ws), "utf8"), beforeState);
        assert.equal(fs.readFileSync(resolveJobFile(ws, "job-lock-cancel"), "utf8"), beforeJob);
        assert.equal(readJobFile(resolveJobFile(ws, "job-lock-cancel")).status, "running");
      } finally {
        fs.unlinkSync(path.join(lockPath, "owner.json"));
        fs.rmdirSync(lockPath);
      }
    } finally {
      if (prevData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
      else process.env.CLAUDE_PLUGIN_DATA = prevData;
    }
  });
});

test("SIGTERM during settleProxyPorts or openCredentialProxy aborts immediately without spawning or leaking proxies (json + rpc)", async () => {
  const { spawn } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");

  // 1. Signal during settleProxyPorts(turnEgressProxy) in both json and rpc modes.
  for (const [mod, fnName] of [
    ["pi.mjs", "runPiTurn"],
    ["rpc.mjs", "runPiRpcTurn"]
  ]) {
    await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, binDir, logPath, readLog }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const profileName = `sig-settle-${mod}-${Date.now()}`;
      const script = `
        import { ${fnName} } from "${path.resolve(`plugins/pi/scripts/lib/${mod}`)}";
        await ${fnName}({
          cwd: process.cwd(),
          prompt: "wait",
          jobId: "sig-settle-${mod}",
          timeoutMs: 30000,
          onProgress: (e) => {
            if (e?.message?.includes("Egress allowlist active")) {
              process.stdout.write("SETTLE_STAGE\\n");
            }
          },
          sandbox: {
            mode: "docker",
            profileName: "${profileName}",
            maxConcurrent: 1,
            auth: false,
            egress: { enabled: true, allow: ["pypi.org"] }
          }
        });
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          FAKE_DOCKER_LOG: logPath,
          FAKE_DOCKER_STATE: stateFile,
          WORKFLOW_TRACE: "0",
          PI_PROXY_SETTLE_MS: "5000"
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      await new Promise((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.stdout.on("data", (chunk) => {
          if (String(chunk).includes("SETTLE_STAGE")) resolve();
        });
        child.on("close", (code) => reject(new Error(`${mod} exited early (${code}): ${stderr}`)));
      });
      const t0 = Date.now();
      child.kill("SIGTERM");
      const code = await new Promise((resolve) => child.on("close", resolve));
      assert.notEqual(code, 0, `${mod}: SIGTERM during settleProxyPorts must exit non-zero`);
      assert.ok(Date.now() - t0 < 1500, `${mod}: SIGTERM must interrupt settleProxyPorts immediately`);
      const calls = readLog();
      assert.equal(calls.some((a) => a[0] === "run"), false, `${mod}: docker run must NOT spawn after signal`);
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal(Object.keys(s.networks).length, 0, `${mod}: pi-egress-* network must be cleaned`);
      assert.equal(Object.keys(s.containers).length, 0, `${mod}: relay container must be cleaned`);
    });
  }

  // 2. Signal during credential proxy settle (before runTurn) closes credentialProxy cleanly without hanging.
  for (const [mod, fnName] of [
    ["pi.mjs", "runPiTurn"],
    ["rpc.mjs", "runPiRpcTurn"]
  ]) {
    await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, binDir, logPath, readLog }) => {
      const fakeHome = path.join(dir, "home");
      const agentDir = path.join(fakeHome, ".pi", "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({
        anthropic: { type: "api_key", key: "sk-ant-test-key" }
      }));
      fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
        providers: {
          anthropic: { baseUrl: "http://127.0.0.1:1/anthropic", api: "anthropic-messages" }
        }
      }));
      const script = `
        ${SIGNAL_LISTEN_HOOK_SCRIPT}
        const { ${fnName} } = await import(${JSON.stringify(path.resolve(`plugins/pi/scripts/lib/${mod}`))});
        try {
          await ${fnName}({
            cwd: process.cwd(),
            prompt: "wait",
            jobId: "sig-cred-${mod}",
            model: "claude-sonnet-4-5",
            timeoutMs: 30000,
            onProgress: (e) => {
              if (e?.message?.includes("Credentials stay on the host")) {
                process.stdout.write("CRED_OPENED\\n");
              }
            },
            sandbox: {
              mode: "docker",
              profileName: "sig-cred-${mod}-${Date.now()}",
              maxConcurrent: 1,
              auth: true,
              provider: "anthropic",
              egress: { enabled: false }
            }
          });
          process.exit(2);
        } catch (err) {
          ${SIGNAL_VERIFY_CLOSED_SCRIPT}
        }
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${binDir}:${process.env.PATH}`,
          FAKE_DOCKER_LOG: logPath,
          WORKFLOW_TRACE: "0",
          PI_PROXY_SETTLE_MS: "5000"
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      await new Promise((resolve, reject) => {
        const onOut = (chunk) => {
          if (String(chunk).includes("CRED_OPENED")) {
            child.stdout.off("data", onOut);
            resolve();
          }
        };
        child.stdout.on("data", onOut);
        child.on("close", (code) => reject(new Error(`${mod} exited early (${code}): ${stderr}`)));
      });
      const t0 = Date.now();
      child.kill("SIGTERM");
      const code = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(code, 1, `${mod}: SIGTERM after openCredentialProxy must handle signal and exit 1 (got ${code})`);
      assert.match(stderr, /Received SIGTERM/, `${mod}: expected handled SIGTERM error in stderr`);
      assert.match(stdout, /PORTS_CLOSED=1\b/, `${mod}: credentialProxy listener must be closed before exit`);
      assert.ok(Date.now() - t0 < 1500, `${mod}: must close credentialProxy and exit immediately without hanging`);
      assert.equal(readLog().some((a) => a[0] === "run"), false, `${mod}: docker run must NOT spawn after signal`);
    });
  }
});

// @ФТ-11: жизненный цикл pi-egress-* при отмене по сигналу и сбоях инициализации (PROP-05)
test("openEgressProxy honors AbortSignal before network/relay creation and rolls back if aborted mid-setup", async () => {
  const { openEgressProxy } = await import("../plugins/pi/scripts/lib/egress-proxy.mjs");
  const { normalizeSandbox } = await import("../plugins/pi/scripts/lib/sandbox.mjs");

  const sandbox = normalizeSandbox({ mode: "docker", profileName: "abort-egress", egress: { enabled: true, allow: ["pypi.org"] } });
  const dockerCalls = [];
  const ac = new AbortController();
  ac.abort(new Error("aborted before open"));

  await assert.rejects(
    openEgressProxy(sandbox, null, {
      jobId: "aborted-job",
      signal: ac.signal,
      runDocker: (cmd, args) => {
        dockerCalls.push([cmd, ...args]);
        return { status: 0, stdout: "", stderr: "" };
      }
    }),
    /aborted before open/
  );
  assert.equal(dockerCalls.length, 0, "aborted signal must prevent any docker network/relay calls");

  // Mid-setup abort after network+relay creation rolls back both.
  const midAc = new AbortController();
  const midCalls = [];
  await assert.rejects(
    openEgressProxy(sandbox, null, {
      jobId: "aborted-mid-job",
      signal: midAc.signal,
      runDocker: (cmd, args) => {
        midCalls.push([cmd, ...args]);
        if (args[0] === "network" && args[1] === "inspect") {
          return { status: 1, stdout: "", stderr: "not found" };
        }
        if (args[0] === "start") {
          midAc.abort(new Error("aborted mid setup"));
        }
        if (args[0] === "exec") {
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 0, stdout: "ok\n", stderr: "" };
      }
    }),
    /aborted mid setup/
  );
  assert.equal(midCalls.some((c) => c[1] === "rm" && c[2] === "-f"), true, "relay rolled back on mid-setup abort");
  assert.equal(midCalls.some((c) => c[1] === "network" && c[2] === "rm"), true, "network rolled back on mid-setup abort");
});

test("onProgress throwing in closeEgressInstance still closes relay and pi-egress-* network (json + rpc)", async () => {
  const { default: fs } = await import("node:fs");
  const { default: http } = await import("node:http");
  const { default: path } = await import("node:path");
  const { runPiTurn } = await import("../plugins/pi/scripts/lib/pi.mjs");
  const { runPiRpcTurn } = await import("../plugins/pi/scripts/lib/rpc.mjs");

  for (const [label, runner] of [
    ["json", runPiTurn],
    ["rpc", runPiRpcTurn]
  ]) {
    await withFakeDockerEnv(FAKE_DOCKER_OK_RUN, async ({ dir, readLog }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const prevState = process.env.FAKE_DOCKER_STATE;
      const prevDelay = process.env.FAKE_DOCKER_DELAY_MS;
      process.env.FAKE_DOCKER_STATE = stateFile;
      process.env.FAKE_DOCKER_DELAY_MS = "150";
      const sandbox = {
        mode: "docker",
        profileName: `progress-throw-${label}-${Date.now()}`,
        maxConcurrent: 1,
        auth: false,
        egress: { enabled: true, allow: ["pypi.org"] }
      };
      let sawTeardownProgress = false;
      try {
        const res = await runner({
          cwd: process.cwd(),
          prompt: "hi",
          jobId: `progress-throw-${label}`,
          timeoutMs: 4000,
          settleGraceMs: 20,
          sandbox,
          onSpawn: () => {
            // Trigger a blocked egress request while the container is running so egress.blocked > 0 at teardown.
            const createCall = readLog().find((a) => a[0] === "create");
            const m = /net\.connect\((\d+),/.exec(createCall?.at(-1) || "");
            assert.ok(m, "expected target port in relay create args");
            const port = Number(m[1]);
            const req = http.request(
              { host: "127.0.0.1", port, method: "GET", path: "http://blocked.invalid/secret" },
              (resp) => resp.resume()
            );
            req.on("error", () => {});
            req.end();
          },
          onProgress: (ev) => {
            if (ev?.message?.includes("request(s)")) {
              sawTeardownProgress = true;
              throw new Error("simulated onProgress failure during teardown");
            }
          }
        });
        assert.equal(res.exitStatus, 0);
        assert.equal(sawTeardownProgress, true, `${label}: expected closeEgressInstance progress callback`);
        const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(Object.keys(s.networks).length, 0, `${label}: pi-egress-* network must still be removed`);
        assert.equal(Object.keys(s.containers).length, 0, `${label}: relay container must still be removed`);
      } finally {
        if (prevState === undefined) delete process.env.FAKE_DOCKER_STATE;
        else process.env.FAKE_DOCKER_STATE = prevState;
        if (prevDelay === undefined) delete process.env.FAKE_DOCKER_DELAY_MS;
        else process.env.FAKE_DOCKER_DELAY_MS = prevDelay;
      }
    });
  }
});

test("onSpawn throwing StateLockTimeoutError kills detached child, removes container, cleans egress, and releases slot (json + rpc)", async () => {
  const { default: fs } = await import("node:fs");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");
  const { StateLockTimeoutError } = await import("../plugins/pi/scripts/lib/state.mjs");
  const { runPiTurn } = await import("../plugins/pi/scripts/lib/pi.mjs");
  const { runPiRpcTurn } = await import("../plugins/pi/scripts/lib/rpc.mjs");

  for (const [label, runner] of [
    ["json", runPiTurn],
    ["rpc", runPiRpcTurn]
  ]) {
    await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, readLog }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const prevState = process.env.FAKE_DOCKER_STATE;
      const prevMode = process.env.FAKE_DOCKER_MODE;
      const profileName = `onspawn-lock-${label}-${Date.now()}`;
      process.env.FAKE_DOCKER_STATE = stateFile;
      process.env.FAKE_DOCKER_MODE = "sleep";
      let spawnedInfo = null;
      try {
        await assert.rejects(
          runner({
            cwd: process.cwd(),
            prompt: "hi",
            jobId: `onspawn-lock-${label}`,
            timeoutMs: 4000,
            settleGraceMs: 20,
            sandbox: {
              mode: "docker",
              profileName,
              maxConcurrent: 1,
              auth: false,
              egress: { enabled: true, allow: ["pypi.org"] }
            },
            onSpawn: (info) => {
              spawnedInfo = info;
              throw new StateLockTimeoutError("simulated lock timeout in onSpawn", {
                lockPath: "/tmp/fake.lock",
                timeoutMs: 5000
              });
            }
          }),
          (err) => err instanceof StateLockTimeoutError
        );
        assert.ok(spawnedInfo?.pid, `${label}: expected spawned child pid`);
        assert.ok(spawnedInfo?.containerName, `${label}: expected containerName`);
        // Give SIGKILL a tick to be reaped by the kernel, then confirm the detached child is dead.
        await new Promise((r) => setTimeout(r, 30));
        assert.throws(() => process.kill(spawnedInfo.pid, 0), { code: "ESRCH" });
        const rmCall = readLog().find(
          (a) => a[0] === "rm" && a.includes(spawnedInfo.containerName)
        );
        assert.ok(rmCall, `${label}: removeSandboxContainer must be called on onSpawn failure`);
        const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(Object.keys(s.networks).length, 0, `${label}: network must be cleaned`);
        assert.equal(Object.keys(s.containers).length, 0, `${label}: relay must be cleaned`);
        const slotDir = path.join(os.tmpdir(), "pi-companion", "slots");
        const remainingSlots = fs.existsSync(slotDir)
          ? fs.readdirSync(slotDir).filter((f) => f.includes(profileName))
          : [];
        assert.equal(remainingSlots.length, 0, `${label}: slot must be released`);
      } finally {
        if (prevState === undefined) delete process.env.FAKE_DOCKER_STATE;
        else process.env.FAKE_DOCKER_STATE = prevState;
        if (prevMode === undefined) delete process.env.FAKE_DOCKER_MODE;
        else process.env.FAKE_DOCKER_MODE = prevMode;
      }
    });
  }
});

test("SIGTERM while egressProxy is opening/open keeps sandbox slot reserved until teardown completes (json + rpc)", async () => {
  const { spawn } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: os } = await import("node:os");
  const { default: path } = await import("node:path");

  const slotDir = path.join(os.tmpdir(), "pi-companion", "slots");

  for (const [label, mod, fnName] of [
    ["json", "pi.mjs", "runPiTurn"],
    ["rpc", "rpc.mjs", "runPiRpcTurn"]
  ]) {
    await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, binDir, logPath, readLog }) => {
      const stateFile = path.join(dir, "docker-state.json");
      const profileName = `slot-hold-sig-${label}-${Date.now()}`;
      const script = `
        import fs from "node:fs";
        import path from "node:path";
        import { ${fnName} } from "${path.resolve(`plugins/pi/scripts/lib/${mod}`)}";
        const slotDir = ${JSON.stringify(slotDir)};
        const profileName = ${JSON.stringify(profileName)};
        const countOwnSlots = () => (fs.existsSync(slotDir) ? fs.readdirSync(slotDir).filter((f) => f.includes(profileName)).length : 0);
        let slotsBeforeSignal = -1;
        let slotsRightAfterSignal = -1;
        try {
          await ${fnName}({
            cwd: process.cwd(),
            prompt: "wait",
            jobId: "slot-hold-sig-${label}",
            timeoutMs: 30000,
            sandbox: {
              mode: "docker",
              profileName,
              maxConcurrent: 1,
              auth: false,
              egress: { enabled: true, allow: ["pypi.org"] }
            },
            onProgress: (ev) => {
              if (slotsRightAfterSignal === -1 && ev?.message?.includes("Egress allowlist active")) {
                slotsBeforeSignal = countOwnSlots();
                process.emit("SIGTERM", "SIGTERM");
                slotsRightAfterSignal = countOwnSlots();
              }
            }
          });
          process.exit(2);
        } catch (err) {
          process.stdout.write(JSON.stringify({
            msg: String(err?.message ?? err),
            slotsBeforeSignal,
            slotsRightAfterSignal,
            slotsAfterTeardown: countOwnSlots()
          }) + "\\n");
          process.exit(0);
        }
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          FAKE_DOCKER_LOG: logPath,
          FAKE_DOCKER_STATE: stateFile,
          WORKFLOW_TRACE: "0",
          PI_PROXY_SETTLE_MS: "5000"
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const code = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(code, 0, `${mod}: child failed (${code}): ${stderr}`);
      const payload = JSON.parse(stdout.trim().split("\n").at(-1));
      assert.match(payload.msg, /Received SIGTERM|Aborted/, `${mod}: expected abort/SIGTERM error`);
      assert.equal(payload.slotsBeforeSignal, 1, `${mod}: expected slot file to exist before SIGTERM`);
      assert.equal(payload.slotsRightAfterSignal, 1, `${mod}: slot must remain reserved while egress is opening/closing`);
      assert.equal(payload.slotsAfterTeardown, 0, `${mod}: slot must be released after teardown completes`);
      assert.equal(readLog().some((a) => a[0] === "run"), false, `${mod}: docker run must not spawn after SIGTERM`);
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      assert.equal(Object.keys(s.networks).length, 0, `${mod}: pi-egress-* network must be cleaned`);
      assert.equal(Object.keys(s.containers).length, 0, `${mod}: relay container must be cleaned`);
    });
  }
});

test("B-17: sandbox clean keeps Created relay on unreadable bucket; cancelJob omits synthetic fields and repeat cancel on orphaned exits 0", async () => {
  const { spawnSync } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { resolveJobFile, readJobFile, resolveStateDir, updateJobRecord } = await import("../plugins/pi/scripts/lib/state.mjs");

  const companion = path.resolve("plugins/pi/scripts/pi-companion.mjs");
  await withFakeDockerEnv(FAKE_DOCKER_COMMON, async ({ dir, binDir, logPath }) => {
    const dataDir = path.join(dir, "plugin-data");
    const ws = path.join(dir, "ws");
    const otherWs = path.join(dir, "other-ws");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(otherWs, { recursive: true });
    const stateFile = path.join(dir, "docker-state.json");
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      CLAUDE_PLUGIN_DATA: dataDir,
      FAKE_DOCKER_LOG: logPath,
      FAKE_DOCKER_STATE: stateFile,
      WORKFLOW_TRACE: "0"
    };
    const prevData = process.env.CLAUDE_PLUGIN_DATA;
    process.env.CLAUDE_PLUGIN_DATA = dataDir;
    try {
      // Corrupt another workspace bucket.
      const otherStateDir = resolveStateDir(otherWs);
      fs.mkdirSync(otherStateDir, { recursive: true });
      fs.writeFileSync(path.join(otherStateDir, "state.json"), "{corrupt", "utf8");

      updateJobRecord(
        ws,
        "job-orph",
        { id: "job-orph", status: "running", pid: 2_147_483_600, engine: "json" },
        { createJobFile: true }
      );
      fs.writeFileSync(stateFile, JSON.stringify({
        runCount: 0,
        networks: {
          "pi-egress-start": { name: "pi-egress-start", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "starting" } }
        },
        containers: {
          "sb-start": { name: "sb-start", status: "Created", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "starting" }, networks: ["pi-egress-start"] },
          "relay-start": { name: "relay-start", status: "Created", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "starting" }, networks: ["bridge", "pi-egress-start"] },
          "sb-exited": { name: "sb-exited", status: "Exited (0) 2m ago", image: "img", labels: { "pi-plugin-cc": "1" }, networks: ["bridge"] }
        }
      }));

      // 1. sandbox clean preserves Created containers/relays when any bucket is unreadable, still cleans Exited.
      const clean = spawnSync(process.execPath, [companion, "sandbox", "clean", "--json"], { cwd: ws, env, encoding: "utf8" });
      assert.equal(clean.status, 0, clean.stderr);
      const cleanPayload = JSON.parse(clean.stdout);
      assert.deepEqual(cleanPayload.removed, ["sb-exited"]);
      assert.deepEqual(cleanPayload.live, ["sb-start"]);
      assert.deepEqual(cleanPayload.keptRelays, ["relay-start"]);
      assert.deepEqual(cleanPayload.keptNetworks, ["pi-egress-start"]);
      assert.ok(Array.isArray(cleanPayload.unreadableBuckets) && cleanPayload.unreadableBuckets.length === 1);

      // 2. cancel on orphaned job with no live container/process persists cancelled without synthetic elapsed/progress and exits 0.
      const cancel = spawnSync(process.execPath, [companion, "cancel", "job-orph", "--json"], { cwd: ws, env, encoding: "utf8" });
      assert.equal(cancel.status, 0, cancel.stderr);
      const stored = readJobFile(resolveJobFile(ws, "job-orph"));
      assert.equal(stored.status, "cancelled");
      assert.equal("elapsed" in stored, false);
      assert.equal("progress" in stored, false);
      assert.equal("bucket" in stored, false);
    } finally {
      if (prevData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
      else process.env.CLAUDE_PLUGIN_DATA = prevData;
    }
  });
});

test("B-08: detached delegate fails closed on corrupt state.json without leaving orphan jobFile or readStoredJob TypeError", async () => {
  const { spawnSync } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { resolveJobsDir, resolveStateDir } = await import("../plugins/pi/scripts/lib/state.mjs");

  const companion = path.resolve("plugins/pi/scripts/pi-companion.mjs");
  const tmp = fs.mkdtempSync(path.join((await import("node:os")).default.tmpdir(), "pi-b08-"));
  const ws = path.join(tmp, "ws");
  const dataDir = path.join(tmp, "data");
  const cfgDir = path.join(tmp, "cfg");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ defaults: { sandbox: { mode: "none" } } }));
  const prevData = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  try {
    const stateDir = resolveStateDir(ws);
    const jobsDir = resolveJobsDir(ws);
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "state.json"), "{corrupt", "utf8");
    const res = spawnSync(
      process.execPath,
      [companion, "delegate", "--background", "--sandbox", "none", "say hi"],
      {
        cwd: ws,
        env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, PI_CONFIG_DIR: cfgDir, WORKFLOW_TRACE: "0" },
        encoding: "utf8"
      }
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr + res.stdout, /unreadable or corrupted/i);
    assert.doesNotMatch(res.stderr + res.stdout, /TypeError/i);
    const jobFiles = fs.readdirSync(jobsDir).filter((f) => f.endsWith(".json"));
    assert.deepEqual(jobFiles, [], "must not leave orphan <jobId>.json when state.json is corrupt");
  } finally {
    if (prevData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = prevData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
