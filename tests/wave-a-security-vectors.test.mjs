import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startCredentialProxy } from "../plugins/pi/scripts/lib/credential-proxy.mjs";
import { startGitProxy } from "../plugins/pi/scripts/lib/git-proxy.mjs";
import { forJournal, redactSecrets } from "../plugins/pi/scripts/lib/redact.mjs";
import { resolveCredentialsMount } from "../plugins/pi/scripts/lib/sandbox.mjs";

const FIXTURE_PATH = path.join(import.meta.dirname, "fixtures", "wave-a-security.json");
const SECURITY_SUITE = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));

const joinParts = (parts) => (Array.isArray(parts) ? parts.join("") : String(parts ?? ""));

function createLcg(seedValue) {
  let state = seedValue >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function startHttpRecorder(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8")
      };
      seen.push(entry);
      handler(req, res, entry);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        seen,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

function sendRawHttp(baseUrl, method, rawPath, headers = {}, body = null) {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method,
        path: rawPath,
        headers
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

test("autonomous security fixture contains complete wave-a-security vector set", () => {
  assert.equal(SECURITY_SUITE.suite, "wave-a-security-vectors");
  const ids = new Set(SECURITY_SUITE.cases.map((c) => c.id));
  for (let i = 1; i <= 13; i += 1) {
    const prefix = `REDACT-${String(i).padStart(2, "0")}-`;
    assert.ok([...ids].some((id) => id.startsWith(prefix)), `missing ${prefix} in fixture`);
  }
  for (let i = 1; i <= 5; i += 1) {
    const prefix = `GITPROXY-${String(i).padStart(2, "0")}-`;
    assert.ok([...ids].some((id) => id.startsWith(prefix)), `missing ${prefix} in fixture`);
  }
  for (let i = 1; i <= 3; i += 1) {
    const prefix = `CREDPROXY-${String(i).padStart(2, "0")}-`;
    assert.ok([...ids].some((id) => id.startsWith(prefix)), `missing ${prefix} in fixture`);
  }
  assert.equal(SECURITY_SUITE.cases.length, 28);
});

test("wave-a-security REDACT-01..13: redactSecrets + forJournal mask 100% and satisfy PROP-06(b) idempotency (@ФТ-10, @S-10)", () => {
  const redactCases = SECURITY_SUITE.cases.filter((c) => c.input.kind === "redaction");
  assert.equal(redactCases.length, 13);

  const resolvedVectors = redactCases.map((c) => ({
    id: c.id,
    text: c.input.text ?? joinParts(c.input.text_parts),
    forbidden: (c.expected.must_not_contain ?? []).concat(
      (c.expected.must_not_contain_parts ?? []).map(joinParts)
    )
  }));

  const REDACTION_MARKER_RE = /<redacted\b/;
  for (const vec of resolvedVectors) {
    assert.ok(vec.text.length > 0 && vec.forbidden.length > 0, `${vec.id}: invalid fixture vector`);

    const once = redactSecrets(vec.text);
    const twice = redactSecrets(once);
    assert.notEqual(once, vec.text, `${vec.id}: expected redaction`);
    assert.match(once, REDACTION_MARKER_RE, `${vec.id}: expected redaction marker in redactSecrets`);
    assert.equal(twice, once, `${vec.id}: redactSecrets must be idempotent (PROP-06(b))`);

    const journalOnce = forJournal(vec.text);
    const journalTwice = forJournal(journalOnce);
    assert.match(journalOnce, REDACTION_MARKER_RE, `${vec.id}: expected redaction marker in forJournal`);
    assert.equal(journalTwice, journalOnce, `${vec.id}: forJournal must be idempotent`);

    // Even when bounded to very small lengths, forJournal redacts BEFORE slicing so partial secret never leaks.
    const tightJournal = forJournal(`prefix ${vec.text} suffix`, 24);
    for (const secret of vec.forbidden) {
      assert.ok(!once.includes(secret), `${vec.id}: secret leaked in redactSecrets: ${once}`);
      assert.ok(!journalOnce.includes(secret), `${vec.id}: secret leaked in forJournal: ${journalOnce}`);
      assert.ok(!tightJournal.includes(secret), `${vec.id}: secret leaked in bounded forJournal: ${tightJournal}`);
    }
  }

  // Randomized multi-secret corpus across 50 combinations (seeded, reproducible).
  const seed = Number(process.env.PBT_SEED ?? 0x20261229) >>> 0;
  const rand = createLcg(seed);
  for (let i = 0; i < 50; i += 1) {
    const pickA = resolvedVectors[Math.floor(rand() * resolvedVectors.length)];
    const pickB = resolvedVectors[Math.floor(rand() * resolvedVectors.length)];
    const sep = rand() < 0.5 ? "\n" : " | ";
    const combined = `step=${i}${sep}${pickA.text}${sep}extra=ok${sep}${pickB.text}`;
    const r1 = redactSecrets(combined);
    const r2 = redactSecrets(r1);
    assert.match(r1, REDACTION_MARKER_RE, `seed=${seed} iter=${i}: expected redaction marker`);
    assert.ok((r1.match(/<redacted\b/g) ?? []).length >= 2, `seed=${seed} iter=${i}: expected marker per secret group`);
    assert.equal(r2, r1, `seed=${seed} iter=${i}: failed idempotency`);
    for (const secret of [...pickA.forbidden, ...pickB.forbidden]) {
      assert.ok(!r1.includes(secret), `seed=${seed} iter=${i}: leaked secret from ${pickA.id}/${pickB.id}`);
    }
    assert.ok(r1.includes("extra=ok"), `seed=${seed} iter=${i}: corrupted benign payload`);
  }
});

test("wave-a-security GITPROXY-01..05: strict path/percent/query rejection with 0 upstream calls (@ФТ-11, @S-14)", async () => {
  const hostToken = `host-secret-${process.pid}-git`;
  const upstream = await startHttpRecorder((_req, res) => {
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    res.end("001e# service=git-upload-pack\n0000");
  });
  const proxy = await startGitProxy({
    hosts: {
      "forge.local": {
        upstream: `http://127.0.0.1:${upstream.port}`,
        token: hostToken,
        allowPush: false
      }
    }
  });
  const localBase = proxy.url.replace("host.docker.internal", "127.0.0.1");
  const authHeader = `Bearer ${proxy.token}`;

  try {
    const cases = SECURITY_SUITE.cases.filter((c) => c.input.kind === "git_proxy_request");
    assert.equal(cases.length, 5);

    const before = upstream.seen.length;
    for (const c of cases) {
      const res = await sendRawHttp(localBase, c.input.method, c.input.url, { authorization: authHeader });
      assert.equal(res.status, c.expected.status, `${c.id}: unexpected status ${res.status}`);
      assert.equal(upstream.seen.length, before, `${c.id}: expected ${c.expected.upstream_calls} upstream calls`);
      assert.ok(!res.body.includes(hostToken), `${c.id}: response leaked host token`);
    }

    // Forbidden write operation returns 403 and 0 upstream calls.
    const pushRes = await sendRawHttp(
      localBase,
      "GET",
      "/forge.local/org/repo.git/info/refs?service=git-receive-pack",
      { authorization: authHeader }
    );
    assert.equal(pushRes.status, 403);
    assert.equal(upstream.seen.length, before);
    assert.ok(!pushRes.body.includes(hostToken));

    // Positive control forwards with host token.
    const okRes = await sendRawHttp(
      localBase,
      "GET",
      "/forge.local/org/repo.git/info/refs?service=git-upload-pack",
      { authorization: authHeader }
    );
    assert.equal(okRes.status, 200);
    assert.equal(upstream.seen.length, before + 1);
    const sentAuth = String(upstream.seen.at(-1).headers.authorization ?? "");
    assert.ok(sentAuth.startsWith("Basic "), "upstream must receive Basic auth");
    assert.ok(Buffer.from(sentAuth.slice(6), "base64").toString("utf8").endsWith(`:${hostToken}`));
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("wave-a-security CREDPROXY-01..03: model route enforcement in both masked and unmasked modes (@ФТ-11, @S-14)", async () => {
  const apiSecret = `cred-secret-${process.pid}-api`;
  const upstream = await startHttpRecorder((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "cmpl-1", choices: [{ finish_reason: "stop", message: { content: "ok" } }] }));
  });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave-a-credproxy-"));
  fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".pi", "agent", "models.json"),
    JSON.stringify({
      providers: {
        "test-provider": {
          baseUrl: `http://127.0.0.1:${upstream.port}`,
          api: "openai-completions",
          models: [{ id: "real-model" }]
        }
      }
    }),
    "utf8"
  );

  const cases = SECURITY_SUITE.cases.filter((c) => c.input.kind === "cred_proxy_request");
  assert.equal(cases.length, 3);

  try {
    for (const model of [null, "test-provider/real-model"]) {
      const proxy = await startCredentialProxy({
        homeDir,
        provider: "test-provider",
        model,
        authEntry: { key: apiSecret }
      });
      const localBase = proxy.url.replace("host.docker.internal", "127.0.0.1");
      const auth = { authorization: `Bearer ${proxy.token}` };

      try {
        const before = upstream.seen.length;
        for (const c of cases) {
          const headers = { ...auth };
          if (c.input.content_type) {
            headers["content-type"] = c.input.content_type;
          }
          const res = await sendRawHttp(localBase, c.input.method, c.input.path, headers, c.input.body);
          assert.equal(res.status, c.expected.status, `model=${model} ${c.id}: unexpected status ${res.status}`);
          assert.equal(upstream.seen.length, before, `model=${model} ${c.id}: leaked request to upstream`);
          assert.ok(!res.body.includes(apiSecret), `model=${model} ${c.id}: response leaked secret`);
        }

        // Valid normalized route with whitespace model must fail specifically on model validation (400).
        const wsRes = await sendRawHttp(
          localBase,
          "POST",
          "/v1/chat/completions?stream=true",
          { ...auth, "content-type": "application/json" },
          '{"model":"   "}'
        );
        assert.equal(wsRes.status, 400);
        assert.match(wsRes.body, /non-empty string model/i);
        assert.equal(upstream.seen.length, before);

        // Positive control succeeds and masks model when configured.
        const okRes = await sendRawHttp(
          localBase,
          "POST",
          "/v1/chat/completions",
          { ...auth, "content-type": "application/json; charset=utf-8" },
          JSON.stringify({ model: "agent-model", messages: [] })
        );
        assert.equal(okRes.status, 200);
        assert.equal(upstream.seen.length, before + 1);
        assert.equal(JSON.parse(upstream.seen.at(-1).body).model, model ? "real-model" : "agent-model");
        assert.equal(upstream.seen.at(-1).headers.authorization, `Bearer ${apiSecret}`);
      } finally {
        await proxy.close();
      }
    }
  } finally {
    await upstream.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("BDD @S-14 resolveCredentialsMount: full fail-closed matrix without fallback or secret leaks ([D-09])", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave-a-creds-"));
  const agentDir = path.join(tmpDir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const authPath = path.join(agentDir, "auth.json");
  const prevTmp = process.env.TMPDIR;
  const isolatedTmp = path.join(tmpDir, "tmp");
  fs.mkdirSync(isolatedTmp, { recursive: true });
  process.env.TMPDIR = isolatedTmp;

  const secretA = `sec-openai-${process.pid}`;
  const secretB = `sec-anthropic-${process.pid}`;

  try {
    // 1. Empty / missing / whitespace provider -> throws before reading auth.json.
    for (const badProvider of ["", "   ", null, undefined]) {
      assert.throws(() => resolveCredentialsMount(agentDir, badProvider), /explicit provider/i);
    }

    // 2. Missing auth.json -> throws without fallback.
    assert.throws(() => resolveCredentialsMount(agentDir, "openai"), /Cannot read host credentials file/i);

    // 3. Corrupt JSON -> throws without secret leak.
    fs.writeFileSync(authPath, `{"openai":"${secretA}"`, "utf8");
    assert.throws(
      () => resolveCredentialsMount(agentDir, "openai"),
      (err) => /invalid JSON/i.test(err.message) && !err.message.includes(secretA)
    );

    // 4. Top-level null / array -> throws.
    for (const payload of ["null", "[]"]) {
      fs.writeFileSync(authPath, payload, "utf8");
      assert.throws(() => resolveCredentialsMount(agentDir, "openai"), /JSON object/i);
    }

    // 5. Valid multi-provider file -> missing / null / prototype keys fail closed; valid provider returns slice only.
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        openai: { key: secretA },
        anthropic: { key: secretB },
        nullProvider: null
      }),
      "utf8"
    );

    for (const key of ["missing", "constructor", "toString"]) {
      assert.throws(
        () => resolveCredentialsMount(agentDir, key),
        (err) => /no entry for provider/i.test(err.message) && !err.message.includes(secretA) && !err.message.includes(secretB)
      );
    }
    assert.throws(() => resolveCredentialsMount(agentDir, "nullProvider"), /is empty/i);

    const slice = resolveCredentialsMount(agentDir, "openai");
    assert.notEqual(slice, authPath);
    const parsedSlice = JSON.parse(fs.readFileSync(slice, "utf8"));
    assert.deepEqual(parsedSlice, { openai: { key: secretA } });
    assert.ok(!fs.readFileSync(slice, "utf8").includes(secretB));
    assert.equal(fs.statSync(slice).mode & 0o777, 0o600);

    // 6. Unreadable auth.json -> fails closed.
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      fs.chmodSync(authPath, 0o000);
      try {
        assert.throws(
          () => resolveCredentialsMount(agentDir, "openai"),
          (err) => /Cannot read host credentials file/i.test(err.message) && !err.message.includes(secretA)
        );
      } finally {
        fs.chmodSync(authPath, 0o600);
      }
    }

    // 7. Unwritable slice dir -> fails closed without fallback.
    const sliceDir = path.join(isolatedTmp, "pi-companion", "auth");
    fs.chmodSync(sliceDir, 0o500);
    try {
      assert.throws(
        () => resolveCredentialsMount(agentDir, "anthropic"),
        (err) => /Cannot write per-provider credential slice/i.test(err.message) && !err.message.includes(secretB)
      );
    } finally {
      fs.chmodSync(sliceDir, 0o700);
    }
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
