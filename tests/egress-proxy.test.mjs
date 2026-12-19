import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig, sanitizeProjectLayer } from "../plugins/pi/scripts/lib/config.mjs";
import {
  activeEgressPolicy,
  checkEgressTarget,
  isPrivateIp,
  parseAllowEntry,
  startEgressProxy,
  verifyInternalNetwork,
  withEgressProxy
} from "../plugins/pi/scripts/lib/egress-proxy.mjs";

test("isPrivateIp catches RFC1918, loopback, link-local, expanded/mapped/transition IPv6", () => {
  for (const ip of [
    "127.0.0.1", "10.0.0.5", "172.16.1.1", "192.168.0.100", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "::", "::0", "::1", "0:0:0:0:0:0:0:1", "0:0:0:0:0:0:0:0", "0::1",
    "fe80::1", "fec0::1", "fc00::1", "fd12::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:192.168.1.1", "0:0:0:0:0:ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1",
    "::127.0.0.1", "::169.254.169.254", "64:ff9b::127.0.0.1", "64:ff9b:1::127.0.0.1",
    "2002:7f00:0001::", "2002:a9fe:a9fe::", "100::1"
  ]) {
    assert.equal(isPrivateIp(ip), true, `expected private: ${ip}`);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isPrivateIp(ip), false, `expected public: ${ip}`);
  }
});

test("parseAllowEntry parses exact/wildcard/host:port and rejects junk port suffixes", () => {
  assert.deepEqual(parseAllowEntry("Registry.NPMJS.org."), { kind: "exact", host: "registry.npmjs.org", port: null });
  assert.deepEqual(parseAllowEntry("*.npmjs.org"), { kind: "wildcard", suffix: "npmjs.org", port: null });
  assert.deepEqual(parseAllowEntry("host.docker.internal:5000"), { kind: "exact", host: "host.docker.internal", port: 5000 });
  assert.equal(parseAllowEntry("example.com:443abc"), null);
  assert.equal(parseAllowEntry("foo.*.bar"), null);
  assert.equal(parseAllowEntry("bad:99999"), null);
  assert.equal(parseAllowEntry(""), null);
});

test("checkEgressTarget allows allowlisted domains and explicit local ports, blocks wildcard *.docker.internal", () => {
  const policy = {
    allow: ["registry.npmjs.org", "*.github.com", "*.docker.internal"],
    allowLocalPorts: [3000, 5000],
    extraHostPorts: [41234]
  };
  assert.equal(checkEgressTarget("registry.npmjs.org", 443, policy).allowed, true);
  assert.equal(checkEgressTarget("api.github.com", 443, policy).allowed, true);
  assert.equal(checkEgressTarget("evil.example", 443, policy).allowed, false);
  assert.equal(checkEgressTarget("169.254.169.254", 80, policy).allowed, false);
  assert.equal(checkEgressTarget("192.168.0.100", 5432, policy).allowed, false);

  assert.deepEqual(checkEgressTarget("host.docker.internal", 3000, policy), {
    allowed: true,
    targetHost: "127.0.0.1",
    localHost: true
  });
  assert.equal(checkEgressTarget("host.docker.internal", 41234, policy).allowed, true);
  // Wildcard `*.docker.internal` must NOT open arbitrary host ports.
  assert.equal(checkEgressTarget("host.docker.internal", 22, policy).allowed, false);
  assert.equal(checkEgressTarget("host.docker.internal", 6443, policy).allowed, false);
});

test("activeEgressPolicy defaults to per-run network (null) and withEgressProxy strips ALL_PROXY", () => {
  assert.equal(activeEgressPolicy({}), null);
  assert.equal(activeEgressPolicy({ egress: { enabled: false, allow: ["pypi.org"] } }), null);

  const policy = activeEgressPolicy({
    egress: { allow: ["pypi.org"], allowLocalPorts: [3000, "8080", "8080abc", "bad"] }
  });
  assert.deepEqual(policy.allowLocalPorts, [3000, 8080]);
  assert.equal(policy.network, null);

  const wired = withEgressProxy(
    { network: "bridge", env: ["FOO=1", "HTTP_PROXY=http://old:1", "ALL_PROXY=socks5://evil:1080", "all_proxy=socks5://evil:1080"] },
    { network: "pi-egress-run1", proxyUrl: "http://egress-proxy:3128" }
  );
  assert.equal(wired.network, "pi-egress-run1");
  assert.ok(wired.env.includes("FOO=1"));
  assert.ok(wired.env.includes("HTTP_PROXY=http://egress-proxy:3128"));
  assert.ok(wired.env.includes("NO_PROXY=localhost,127.0.0.1,::1"));
  assert.equal(wired.env.some((e) => e.startsWith("ALL_PROXY=") || e.startsWith("all_proxy=")), false);
  assert.equal(wired.env.includes("HTTP_PROXY=http://old:1"), false);
});

test("project config cannot override sandbox.egress or sandbox.network even when trustProjectConfig=true", () => {
  const warnings = [];
  const cleaned = sanitizeProjectLayer(
    { defaults: { sandbox: { egress: { allow: ["*"] } } } },
    warnings
  );
  assert.equal("egress" in (cleaned.defaults.sandbox ?? {}), false);
  assert.ok(warnings.some((w) => w.includes("sandbox.egress ignored")));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-egress-trust-"));
  const cfgDir = path.join(tmp, "user");
  const wsDir = path.join(tmp, "ws");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".pia"), { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({
    trustProjectConfig: true,
    defaults: { sandbox: { egress: { enabled: true, allow: ["pypi.org"] } } }
  }));
  fs.writeFileSync(path.join(wsDir, ".pia", "config.json"), JSON.stringify({
    defaults: { sandbox: { egress: { enabled: false, allow: ["*"] }, network: "bridge" } }
  }));
  const prev = process.env.PI_CONFIG_DIR;
  process.env.PI_CONFIG_DIR = cfgDir;
  try {
    const loaded = loadConfig(wsDir);
    assert.deepEqual(loaded.config.defaults.sandbox.egress, { enabled: true, allow: ["pypi.org"] });
    assert.equal("network" in loaded.config.defaults.sandbox, false);
    assert.ok(loaded.warnings.some((w) => w.includes("sandbox.egress ignored")));
    assert.ok(loaded.warnings.some((w) => w.includes("sandbox.network ignored")));
  } finally {
    if (prev === undefined) delete process.env.PI_CONFIG_DIR;
    else process.env.PI_CONFIG_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verifyInternalNetwork distinguishes internal and non-internal networks", () => {
  assert.deepEqual(verifyInternalNetwork("net", () => ({ status: 1, stdout: "" })), { exists: false, internal: false });
  assert.deepEqual(verifyInternalNetwork("net", () => ({ status: 0, stdout: "false\n" })), { exists: true, internal: false });
  assert.deepEqual(verifyInternalNetwork("net", () => ({ status: 0, stdout: "true\n" })), { exists: true, internal: true });
});

test("startEgressProxy rewrites Host header, rejects userinfo, forwards allowed local port, blocks disallowed/rebind", async () => {
  let seenHost = null;
  const localTarget = http.createServer((req, res) => {
    seenHost = req.headers.host;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("local-stand-ok");
  });
  await new Promise((resolve) => localTarget.listen(0, "127.0.0.1", resolve));
  const localPort = localTarget.address().port;

  const prevTrace = process.env.WORKFLOW_TRACE;
  process.env.WORKFLOW_TRACE = "0";
  const warnings = [];
  const proxy = await startEgressProxy({
    allow: ["rebind.example"],
    allowLocalPorts: [localPort],
    onWarning: (m) => warnings.push(m),
    resolveHost: async (host) => {
      if (host === "rebind.example") {
        throw new Error("resolved to private IP 169.254.169.254");
      }
      return "93.184.216.34";
    }
  });

  try {
    // 1. Allowed local stand via HTTP proxy (spoofed Host header must be rewritten)
    const okRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: proxy.port,
          method: "GET",
          path: `http://host.docker.internal:${localPort}/health`,
          headers: { Host: "evil-vhost.internal" }
        },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body, "local-stand-ok");
    assert.equal(seenHost, `host.docker.internal:${localPort}`);

    // 2. URL userinfo rejected -> 400
    const userinfoStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: proxy.port,
          method: "GET",
          path: `http://evil@host.docker.internal:${localPort}/`
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(userinfoStatus, 400);

    // 3. Disallowed host port (22) -> 403
    const blockedPort = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: proxy.port, method: "GET", path: "http://host.docker.internal:22/" },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(blockedPort, 403);

    // 4. Disallowed domain via CONNECT -> 403
    const connectBlocked = await new Promise((resolve) => {
      const sock = net.connect(proxy.port, "127.0.0.1", () => {
        sock.write("CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n");
      });
      let out = "";
      sock.on("data", (d) => (out += d.toString()));
      sock.on("end", () => resolve(out));
    });
    assert.match(connectBlocked, /403 Forbidden/);

    // 5. DNS rebinding -> 403
    const rebindBlocked = await new Promise((resolve) => {
      const sock = net.connect(proxy.port, "127.0.0.1", () => {
        sock.write("CONNECT rebind.example:443 HTTP/1.1\r\nHost: rebind.example:443\r\n\r\n");
      });
      let out = "";
      sock.on("data", (d) => (out += d.toString()));
      sock.on("end", () => resolve(out));
    });
    assert.match(rebindBlocked, /403 Forbidden/);

    const stats = proxy.stats();
    assert.equal(stats.allowed, 1);
    assert.equal(stats.blocked, 3);
    assert.equal(warnings.length, 3);
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
    await proxy.close();
    await new Promise((resolve) => localTarget.close(resolve));
  }
});
