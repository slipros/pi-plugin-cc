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

test("hook trace bridge is disabled when WORKFLOW_TRACE is 0, false, off, or no", () => {
  for (const disabled of ["0", "false", "FALSE", " off ", "No"]) {
    assert.equal(
      prepareHookTraceBridge({ jobId: "j1", env: { WORKFLOW_TRACE: disabled } }),
      null,
      `expected null for WORKFLOW_TRACE=${JSON.stringify(disabled)}`
    );
  }
});

test("flushHookTraceBridge returns 0, emits nothing, and still cleans up temp file when WORKFLOW_TRACE is disabled", () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-disabled-"));
  try {
    for (const disabled of ["0", "false", "off", "no"]) {
      const bridge = prepareHookTraceBridge({ jobId: "j-dis", env: { WORKFLOW_TRACE: "1" } });
      assert.ok(bridge?.hostFile);
      fs.writeFileSync(
        bridge.hostFile,
        JSON.stringify({ component: "hook.test-guard", op: "nudge", status: "ok" }) + "\n",
        "utf8"
      );
      const count = flushHookTraceBridge(bridge, {
        jobId: "j-dis",
        cwd: "/tmp/my-repo",
        env: { WORKFLOW_TRACE: disabled, WORKFLOW_TRACE_DIR: traceDir }
      });
      assert.equal(count, 0, `expected 0 ingested for WORKFLOW_TRACE=${disabled}`);
      assert.equal(fs.existsSync(bridge.hostFile), false, "bridge temp file must be deleted even when disabled");
    }
    assert.equal(fs.readdirSync(traceDir).length, 0);
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("flushHookTraceBridge ignores whitespace-only WORKFLOW_TRACE_* and unconvertible cwd", () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-blank-"));
  try {
    const env = {
      WORKFLOW_TRACE: "1",
      WORKFLOW_TRACE_DIR: traceDir,
      WORKFLOW_TRACE_ID: "host-blank-1",
      WORKFLOW_TRACE_REPO: "   ",
      WORKFLOW_EPIC: "   "
    };
    const bridge = prepareHookTraceBridge({ jobId: "j-blank", env });
    fs.writeFileSync(
      bridge.hostFile,
      JSON.stringify({ component: "hook.test-guard", op: "nudge", status: "ok" }) + "\n",
      "utf8"
    );
    const count = flushHookTraceBridge(bridge, { jobId: "j-blank", cwd: "/tmp/fallback-cwd", env });
    assert.equal(count, 1);

    const bridgeBadCwd = prepareHookTraceBridge({ jobId: "j-bad-cwd", env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: traceDir } });
    fs.writeFileSync(
      bridgeBadCwd.hostFile,
      JSON.stringify({ component: "hook.test-guard", op: "nudge", status: "ok" }) + "\n",
      "utf8"
    );
    const countBadCwd = flushHookTraceBridge(bridgeBadCwd, {
      jobId: "j-bad-cwd",
      cwd: Object.create(null),
      env: { WORKFLOW_TRACE: "1", WORKFLOW_TRACE_DIR: traceDir, WORKFLOW_TRACE_ENV: "prod" }
    });
    assert.equal(countBadCwd, 1);

    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    const lines = fs
      .readFileSync(path.join(traceDir, files[0]), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(lines[0].repo, "/tmp/fallback-cwd");
    assert.equal(lines[0].env, "test");
    assert.equal(lines[1].repo, "");
    assert.equal(lines[1].env, "prod");
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("hook trace bridge preserves full cwd path so /tmp/ prefixes classify as test without mutating process.env", () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-cwd-"));
  const prevTrace = process.env.WORKFLOW_TRACE;
  process.env.WORKFLOW_TRACE = "0";
  const env = {
    WORKFLOW_TRACE: "1",
    WORKFLOW_TRACE_DIR: traceDir,
    WORKFLOW_TRACE_ID: "host-cwd-1"
  };
  try {
    const bridge = prepareHookTraceBridge({ jobId: "j-cwd", env });
    assert.ok(bridge?.hostFile);
    fs.writeFileSync(
      bridge.hostFile,
      JSON.stringify({
        component: "hook.test-guard",
        op: "nudge",
        status: "ok",
        trace_id: "spoofed",
        env: "prod"
      }) + "\n",
      "utf8"
    );
    const n = flushHookTraceBridge(bridge, { jobId: "j-cwd", cwd: "/tmp/my-repo", env });
    assert.equal(n, 1);
    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    const rec = JSON.parse(fs.readFileSync(path.join(traceDir, files[0]), "utf8").trim());
    assert.equal(rec.repo, "/tmp/my-repo", "full cwd must be kept instead of path.basename(cwd)");
    assert.equal(rec.env, "test", "/tmp/ prefix must classify span as test");
    assert.equal(rec.env_explicit, false);
    assert.equal(rec.trace_id, "host-cwd-1");
    assert.equal(process.env.WORKFLOW_TRACE, "0", "process.env must not be mutated");

    // Explicit WORKFLOW_TRACE_ENV=prod wins over /tmp/ cwd; explicit WORKFLOW_TRACE_REPO wins over cwd fallback.
    const bridgeProd = prepareHookTraceBridge({ jobId: "j-prod", env: { ...env, WORKFLOW_TRACE_ENV: "prod" } });
    fs.writeFileSync(bridgeProd.hostFile, JSON.stringify({ component: "hook.test-guard", op: "nudge" }) + "\n", "utf8");
    flushHookTraceBridge(bridgeProd, {
      jobId: "j-prod",
      cwd: "/tmp/my-repo",
      env: { ...env, WORKFLOW_TRACE_ENV: "prod" }
    });
    const bridgeExplicitRepo = prepareHookTraceBridge({
      jobId: "j-repo",
      env: { ...env, WORKFLOW_TRACE_REPO: "/home/u/work/app" }
    });
    fs.writeFileSync(bridgeExplicitRepo.hostFile, JSON.stringify({ component: "hook.test-guard", op: "nudge" }) + "\n", "utf8");
    flushHookTraceBridge(bridgeExplicitRepo, {
      jobId: "j-repo",
      cwd: "/tmp/my-repo",
      env: { ...env, WORKFLOW_TRACE_REPO: "/home/u/work/app" }
    });

    const lines = fs
      .readFileSync(path.join(traceDir, files[0]), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.equal(lines[1].repo, "/tmp/my-repo");
    assert.equal(lines[1].env, "prod");
    assert.equal(lines[1].env_explicit, true);
    assert.equal(lines[2].repo, "/home/u/work/app");
    assert.equal(lines[2].env, "prod");
    assert.equal(lines[2].env_explicit, false);
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("hook trace bridge handles /var/folders, /private/tmp, non-tmp prefix boundaries, empty cwd, and isolated env WORKFLOW_TRACE_DIR", () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-edge-"));
  const unusedGlobalDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-global-"));
  const prevTrace = process.env.WORKFLOW_TRACE;
  const prevDir = process.env.WORKFLOW_TRACE_DIR;
  process.env.WORKFLOW_TRACE = "0";
  process.env.WORKFLOW_TRACE_DIR = unusedGlobalDir;
  const env = {
    WORKFLOW_TRACE: "1",
    WORKFLOW_TRACE_DIR: traceDir,
    WORKFLOW_TRACE_ID: "host-edge-1"
  };

  try {
    const cases = [
      { cwd: "/var/folders/ab/cd/T/my-repo", expectedRepo: "/var/folders/ab/cd/T/my-repo", expectedEnv: "test" },
      { cwd: "/private/tmp/my-repo", expectedRepo: "/private/tmp/my-repo", expectedEnv: "test" },
      { cwd: "/tmp-prod/my-repo", expectedRepo: "/tmp-prod/my-repo", expectedEnv: "prod" },
      { cwd: "", expectedRepo: "", expectedEnv: "prod" }
    ];

    for (const [idx, c] of cases.entries()) {
      const bridge = prepareHookTraceBridge({ jobId: `j-edge-${idx}`, env });
      fs.writeFileSync(
        bridge.hostFile,
        JSON.stringify({ component: "hook.test-guard", op: "nudge", status: "ok" }) + "\n" +
          JSON.stringify({ component: "hook.protect-secrets", op: "deny", status: "blocked" }) + "\n",
        "utf8"
      );
      const count = flushHookTraceBridge(bridge, { jobId: `j-edge-${idx}`, cwd: c.cwd, env });
      assert.equal(count, 2);
    }

    assert.equal(fs.readdirSync(unusedGlobalDir).length, 0, "must not write to global WORKFLOW_TRACE_DIR");
    assert.equal(process.env.WORKFLOW_TRACE, "0");
    assert.equal(process.env.WORKFLOW_TRACE_DIR, unusedGlobalDir);

    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const lines = fs
      .readFileSync(path.join(traceDir, files[0]), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, 8);

    for (const [idx, c] of cases.entries()) {
      for (const offset of [0, 1]) {
        const rec = lines[idx * 2 + offset];
        assert.equal(rec.repo ?? "", c.expectedRepo, `case #${idx} span #${offset} repo`);
        assert.equal(rec.env, c.expectedEnv, `case #${idx} span #${offset} env`);
        assert.equal(rec.env_explicit, false);
      }
    }
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    if (prevDir === undefined) delete process.env.WORKFLOW_TRACE_DIR;
    else process.env.WORKFLOW_TRACE_DIR = prevDir;
    fs.rmSync(traceDir, { recursive: true, force: true });
    fs.rmSync(unusedGlobalDir, { recursive: true, force: true });
  }
});

test("hook trace bridge ignores untrusted /tmp markers in container error and attrs when classifying host env", () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-htb-trust-"));
  const env = {
    WORKFLOW_TRACE: "1",
    WORKFLOW_TRACE_DIR: traceDir,
    WORKFLOW_TRACE_ID: "host-trust-1"
  };
  try {
    const bridge = prepareHookTraceBridge({ jobId: "j-real", env });
    assert.ok(bridge?.hostFile);
    fs.writeFileSync(
      bridge.hostFile,
      JSON.stringify({
        component: "hook.protect-secrets",
        op: "deny",
        status: "blocked",
        error: "blocked /tmp/tmp.spoof",
        attrs: {
          tool: "bash",
          path: "/tmp/pytest-of-u/x",
          target: "/tmp/wave1-drill/y",
          cwd: "/var/folders/a/b/T/spoof"
        }
      }) + "\n",
      "utf8"
    );

    const count = flushHookTraceBridge(bridge, { jobId: "j-real", cwd: "/home/u/work/prod-app", env });
    assert.equal(count, 1);
    const files = fs.readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const rec = JSON.parse(fs.readFileSync(path.join(traceDir, files[0]), "utf8").trim());
    assert.equal(rec.component, "hook.protect-secrets");
    assert.equal(rec.op, "deny");
    assert.equal(rec.status, "blocked");
    assert.equal(rec.repo, "/home/u/work/prod-app");
    assert.equal(rec.env, "prod");
    assert.equal(rec.env_explicit, false);
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});
