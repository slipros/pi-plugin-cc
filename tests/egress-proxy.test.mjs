import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig, sanitizeProjectLayer } from "../plugins/pi/scripts/lib/config.mjs";
import {
  EGRESS_JOB_LABEL,
  EGRESS_LABEL,
  EGRESS_RELAY_ROLE,
  EGRESS_ROLE_LABEL,
  activeEgressPolicy,
  checkEgressTarget,
  cleanSandboxResources,
  cleanupEgressForJob,
  isPrivateIp,
  openEgressProxy,
  parseAllowEntry,
  sanitizeEgressJobLabel,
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

function createFakeDockerState() {
  const containers = new Map();
  const networks = new Map();
  const calls = [];

  function parseCreateLabels(args) {
    const labels = {};
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--label" && args[i + 1]) {
        const raw = args[i + 1];
        const eq = raw.indexOf("=");
        if (eq === -1) labels[raw] = "";
        else labels[raw.slice(0, eq)] = raw.slice(eq + 1);
        i += 1;
      }
    }
    return labels;
  }

  function formatLabels(labels) {
    return Object.entries(labels)
      .map(([k, v]) => `${k}=${v}`)
      .join(",");
  }

  function matchesFilters(labels, args) {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--filter" && args[i + 1]?.startsWith("label=")) {
        const spec = args[i + 1].slice("label=".length);
        const eq = spec.indexOf("=");
        const key = eq === -1 ? spec : spec.slice(0, eq);
        const val = eq === -1 ? "" : spec.slice(eq + 1);
        if (labels[key] !== val) {
          return false;
        }
      }
    }
    return true;
  }

  const runDocker = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === "network" && args[1] === "inspect") {
      const name = args.at(-1);
      const net = networks.get(name);
      if (!net) return { status: 1, stdout: "", stderr: "not found" };
      if (args.includes("{{.Internal}}")) return { status: 0, stdout: `${net.internal}\n`, stderr: "" };
      if (args.includes("{{json .Labels}}")) return { status: 0, stdout: `${JSON.stringify(net.labels)}\n`, stderr: "" };
      if (args.includes("{{json .Containers}}")) {
        const attached = {};
        for (const c of containers.values()) {
          if (c.networks.has(name)) attached[c.name] = { Name: c.name };
        }
        return { status: 0, stdout: `${JSON.stringify(attached)}\n`, stderr: "" };
      }
      return { status: 0, stdout: "{}\n", stderr: "" };
    }
    if (args[0] === "network" && args[1] === "create") {
      const name = args.at(-1);
      networks.set(name, {
        name,
        internal: args.includes("--internal"),
        labels: parseCreateLabels(args)
      });
      return { status: 0, stdout: `${name}\n`, stderr: "" };
    }
    if (args[0] === "network" && args[1] === "rm") {
      const name = args[2];
      if (!networks.has(name)) return { status: 1, stdout: "", stderr: "not found" };
      networks.delete(name);
      return { status: 0, stdout: `${name}\n`, stderr: "" };
    }
    if (args[0] === "network" && args[1] === "ls") {
      const lines = [...networks.values()]
        .filter((n) => matchesFilters(n.labels, args))
        .map((n) => `${n.name}\t${formatLabels(n.labels)}`);
      return { status: 0, stdout: lines.join("\n"), stderr: "" };
    }
    if (args[0] === "network" && args[1] === "connect") {
      const netName = args[4];
      const containerName = args[5];
      const c = containers.get(containerName);
      if (!c || !networks.has(netName)) return { status: 1, stdout: "", stderr: "connect failed" };
      c.networks.add(netName);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "create") {
      const nameIdx = args.indexOf("--name");
      const name = args[nameIdx + 1];
      containers.set(name, {
        name,
        status: "Created",
        image: "pi-plugin-sandbox:latest",
        labels: parseCreateLabels(args),
        networks: new Set(["bridge"])
      });
      return { status: 0, stdout: `${name}\n`, stderr: "" };
    }
    if (args[0] === "start") {
      const c = containers.get(args[1]);
      if (!c) return { status: 1, stdout: "", stderr: "not found" };
      c.status = "Up 1 second";
      return { status: 0, stdout: `${args[1]}\n`, stderr: "" };
    }
    if (args[0] === "exec") {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "inspect") {
      const name = args.at(-1);
      const c = containers.get(name);
      if (!c) return { status: 1, stdout: "", stderr: "not found" };
      if (args.includes("{{.State.Running}}")) {
        return { status: 0, stdout: `${/^Up\b/i.test(c.status)}\n`, stderr: "" };
      }
      if (args.includes("{{json .Config.Labels}}")) {
        return { status: 0, stdout: `${JSON.stringify(c.labels)}\n`, stderr: "" };
      }
      if (args.includes("{{json .NetworkSettings.Networks}}")) {
        const obj = {};
        for (const n of c.networks) obj[n] = {};
        return { status: 0, stdout: `${JSON.stringify(obj)}\n`, stderr: "" };
      }
      return { status: 0, stdout: "{}\n", stderr: "" };
    }
    if (args[0] === "ps") {
      const lines = [...containers.values()]
        .filter((c) => matchesFilters(c.labels, args))
        .map((c) =>
          args.includes("{{.Names}}\t{{.Labels}}")
            ? `${c.name}\t${formatLabels(c.labels)}`
            : `${c.name}\t${c.status}\t${c.image}\t${formatLabels(c.labels)}`
        );
      return { status: 0, stdout: lines.join("\n"), stderr: "" };
    }
    if (args[0] === "rm") {
      const name = args.at(-1);
      if (!containers.has(name)) return { status: 1, stdout: "", stderr: "not found" };
      containers.delete(name);
      return { status: 0, stdout: `${name}\n`, stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `unsupported: ${args.join(" ")}` };
  };

  return { containers, networks, calls, runDocker };
}

test("sanitizeEgressJobLabel sanitizes unsafe chars, rejects empty/punctuation, and caps length", () => {
  assert.equal(sanitizeEgressJobLabel(null), null);
  assert.equal(sanitizeEgressJobLabel(""), null);
  assert.equal(sanitizeEgressJobLabel("///!!!"), null);
  assert.equal(sanitizeEgressJobLabel("job/1:alpha beta"), "job-1-alpha-beta");
  assert.equal(sanitizeEgressJobLabel("x".repeat(200)).length, 128);
});

test("openEgressProxy labels per-run network and relay with pi-plugin-cc=1 and job id, and close is idempotent", async () => {
  const prevTrace = process.env.WORKFLOW_TRACE;
  process.env.WORKFLOW_TRACE = "0";
  try {
    const fake = createFakeDockerState();
    const egress = await openEgressProxy(
      { mode: "docker", egress: { enabled: true, allow: ["pypi.org"] } },
      null,
      { jobId: "delegate/job:42", runDocker: fake.runDocker }
    );
    assert.equal(fake.networks.size, 1);
    assert.equal(fake.containers.size, 1);
    const net = fake.networks.get(egress.network);
    const relay = fake.containers.get(egress.relayContainer);
    assert.equal(net.internal, true);
    assert.equal(net.labels[EGRESS_LABEL], "1");
    assert.equal(net.labels[EGRESS_JOB_LABEL], "delegate-job-42");
    assert.equal(relay.labels[EGRESS_LABEL], "1");
    assert.equal(relay.labels[EGRESS_ROLE_LABEL], EGRESS_RELAY_ROLE);
    assert.equal(relay.labels[EGRESS_JOB_LABEL], "delegate-job-42");

    await Promise.all([egress.close(), egress.close()]);
    assert.equal(fake.networks.size, 0);
    assert.equal(fake.containers.size, 0);
    assert.equal(fake.calls.filter((c) => c[1] === "network" && c[2] === "rm").length, 1);
    assert.equal(fake.calls.filter((c) => c[1] === "rm").length, 1);

    // Without jobId: omit pi-plugin-cc-job label instead of emitting an empty label.
    const fakeNoJob = createFakeDockerState();
    const egressNoJob = await openEgressProxy(
      { mode: "docker", egress: { enabled: true, allow: ["pypi.org"] } },
      null,
      { runDocker: fakeNoJob.runDocker }
    );
    assert.equal(EGRESS_JOB_LABEL in fakeNoJob.networks.get(egressNoJob.network).labels, false);
    assert.equal(EGRESS_JOB_LABEL in fakeNoJob.containers.get(egressNoJob.relayContainer).labels, false);
    await egressNoJob.close();
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
  }
});

test("openEgressProxy rolls back created network when relay creation or readiness fails", async () => {
  const prevTrace = process.env.WORKFLOW_TRACE;
  process.env.WORKFLOW_TRACE = "0";
  try {
    const fake = createFakeDockerState();
    const failingDocker = (cmd, args) => {
      if (args[0] === "create") {
        return { status: 1, stdout: "", stderr: "relay boom" };
      }
      return fake.runDocker(cmd, args);
    };
    await assert.rejects(
      openEgressProxy(
        { mode: "docker", egress: { enabled: true, allow: ["pypi.org"] } },
        null,
        { jobId: "fail-relay", runDocker: failingDocker }
      ),
      /relay boom/
    );
    assert.equal(fake.networks.size, 0, "created internal network must be removed on relay failure");
    assert.equal(fake.containers.size, 0);

    const fakeNotReady = createFakeDockerState();
    const neverReadyDocker = (cmd, args) => {
      if (args[0] === "exec") {
        return { status: 1, stdout: "", stderr: "" };
      }
      if (args[0] === "inspect" && args.includes("{{.State.Running}}")) {
        return { status: 0, stdout: "false\n", stderr: "" };
      }
      return fakeNotReady.runDocker(cmd, args);
    };
    await assert.rejects(
      openEgressProxy(
        { mode: "docker", egress: { enabled: true, allow: ["pypi.org"] } },
        null,
        { jobId: "not-ready", runDocker: neverReadyDocker }
      ),
      /failed to become ready/
    );
    assert.equal(fakeNotReady.networks.size, 0);
    assert.equal(fakeNotReady.containers.size, 0);
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
  }
});

test("cleanupEgressForJob isolates resources to one job, verifies labels on saved names, and is idempotent", () => {
  const fake = createFakeDockerState();
  fake.networks.set("pi-egress-j1", { name: "pi-egress-j1", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-1" } });
  fake.containers.set("pi-egress-relay-j1", { name: "pi-egress-relay-j1", status: "Up 5s", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-1" }, networks: new Set(["bridge", "pi-egress-j1"]) });
  fake.networks.set("pi-egress-j2", { name: "pi-egress-j2", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-2" } });
  fake.containers.set("pi-egress-relay-j2", { name: "pi-egress-relay-j2", status: "Up 5s", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-2" }, networks: new Set(["bridge", "pi-egress-j2"]) });
  fake.networks.set("pi-egress-shared", { name: "pi-egress-shared", internal: true, labels: { "pi-plugin-cc": "1" } });
  fake.containers.set("unowned-relay", { name: "unowned-relay", status: "Up 5s", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay" }, networks: new Set(["bridge", "pi-egress-shared"]) });
  fake.networks.set("pi-egress-j3", { name: "pi-egress-j3", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-3-alpha" } });
  fake.containers.set("pi-egress-relay-j3", { name: "pi-egress-relay-j3", status: "Up 5s", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-3-alpha" }, networks: new Set(["bridge", "pi-egress-j3"]) });
  fake.networks.set("pi-egress-legacy", { name: "pi-egress-legacy", internal: true, labels: {} });
  fake.containers.set("foreign-relay", { name: "foreign-relay", status: "Up 5s", image: "img", labels: {}, networks: new Set(["pi-egress-legacy"]) });

  // Passing labeled resources belonging to job-2 when cancelling job-1 must NOT remove them.
  const crossJob = cleanupEgressForJob(
    { jobId: "job-1", networkName: "pi-egress-j2", relayName: "pi-egress-relay-j2" },
    fake.runDocker
  );
  assert.deepEqual(crossJob, { removedRelays: ["pi-egress-relay-j1"], removedNetworks: ["pi-egress-j1"] });
  assert.equal(fake.networks.has("pi-egress-j2"), true);
  assert.equal(fake.containers.has("pi-egress-relay-j2"), true);

  // Resources with pi-plugin-cc=1 but ownerJob === null (e.g. shared network) must NOT be removed.
  const unowned = cleanupEgressForJob(
    { jobId: "job-1", networkName: "pi-egress-shared", relayName: "unowned-relay" },
    fake.runDocker
  );
  assert.deepEqual(unowned, { removedRelays: [], removedNetworks: [] });
  assert.equal(fake.networks.has("pi-egress-shared"), true);
  assert.equal(fake.containers.has("unowned-relay"), true);

  // Unlabeled saved names must NOT be removed.
  const unlabeled = cleanupEgressForJob(
    { jobId: "job-1", networkName: "pi-egress-legacy", relayName: "foreign-relay" },
    fake.runDocker
  );
  assert.deepEqual(unlabeled, { removedRelays: [], removedNetworks: [] });
  assert.equal(fake.networks.has("pi-egress-legacy"), true);
  assert.equal(fake.containers.has("foreign-relay"), true);

  // Sanitized jobId matches sanitized label value.
  const sanitized = cleanupEgressForJob(
    { jobId: "job/3:alpha", networkName: "pi-egress-j3", relayName: "pi-egress-relay-j3" },
    fake.runDocker
  );
  assert.deepEqual(sanitized, { removedRelays: ["pi-egress-relay-j3"], removedNetworks: ["pi-egress-j3"] });

  // Repeat call must be idempotent.
  const second = cleanupEgressForJob({ jobId: "job-1" }, fake.runDocker);
  assert.deepEqual(second, { removedRelays: [], removedNetworks: [] });
});

test("openEgressProxy shared policy.network omits job label and survives cancelling one concurrent job", async () => {
  const prevTrace = process.env.WORKFLOW_TRACE;
  process.env.WORKFLOW_TRACE = "0";
  const fake = createFakeDockerState();
  const sandbox = { mode: "docker", egress: { enabled: true, allow: ["pypi.org"], network: "shared-net" } };
  const eA = await openEgressProxy(sandbox, null, { jobId: "job-A", runDocker: fake.runDocker });
  const eB = await openEgressProxy(sandbox, null, { jobId: "job-B", runDocker: fake.runDocker });
  try {
    const sharedNet = fake.networks.get("shared-net");
    assert.equal(sharedNet.labels[EGRESS_LABEL], "1");
    assert.equal(EGRESS_JOB_LABEL in sharedNet.labels, false);

    // Cancel job-A while job-B is still active on shared-net: only job-A's relay is removed.
    const res = cleanupEgressForJob(
      { jobId: "job-A", networkName: eA.network, relayName: eA.relayContainer },
      fake.runDocker
    );
    assert.deepEqual(res, { removedRelays: [eA.relayContainer], removedNetworks: [] });
    assert.equal(fake.networks.has("shared-net"), true);
    assert.equal(fake.containers.has(eB.relayContainer), true);

    await eA.close();
    assert.equal(fake.networks.has("shared-net"), true);
    assert.equal(fake.containers.has(eB.relayContainer), true);
  } finally {
    await eA.close();
    await eB.close();
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
  }
});

test("cleanSandboxResources preserves active sandbox and relay containers in Created/Restarting status", () => {
  const fake = createFakeDockerState();
  // Active job A in Created status (mid-startup before `docker start`)
  fake.networks.set("pi-egress-a", { name: "pi-egress-a", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-a" } });
  fake.containers.set("sb-a", { name: "sb-a", status: "Created", image: "img", labels: { "pi-plugin-cc": "1" }, networks: new Set(["pi-egress-a"]) });
  fake.containers.set("relay-a", { name: "relay-a", status: "Created", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-a" }, networks: new Set(["bridge", "pi-egress-a"]) });
  // Active job R in Restarting status
  fake.networks.set("pi-egress-r", { name: "pi-egress-r", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-r" } });
  fake.containers.set("sb-r", { name: "sb-r", status: "Restarting (1) 2s ago", image: "img", labels: { "pi-plugin-cc": "1" }, networks: new Set(["pi-egress-r"]) });
  fake.containers.set("relay-r", { name: "relay-r", status: "Up 10s", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-r" }, networks: new Set(["bridge", "pi-egress-r"]) });
  // Orphan resources stuck in Created without any active job MUST still be cleaned
  fake.networks.set("pi-egress-orphan", { name: "pi-egress-orphan", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-orphan" } });
  fake.containers.set("sb-orphan", { name: "sb-orphan", status: "Created", image: "img", labels: { "pi-plugin-cc": "1" }, networks: new Set(["pi-egress-orphan"]) });
  fake.containers.set("relay-orphan", { name: "relay-orphan", status: "Created", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-orphan" }, networks: new Set(["bridge", "pi-egress-orphan"]) });

  const result = cleanSandboxResources({
    all: false,
    activeJobs: [
      { id: "job-a", containerName: "sb-a" },
      { id: "job-r", containerName: "sb-r" }
    ],
    runDocker: fake.runDocker
  });

  assert.deepEqual(result.removed, ["sb-orphan"]);
  assert.deepEqual(result.removedRelays, ["relay-orphan"]);
  assert.deepEqual(result.removedNetworks, ["pi-egress-orphan"]);
  assert.deepEqual(result.live.sort(), ["sb-a", "sb-r"]);
  assert.deepEqual(result.keptRelays.sort(), ["relay-a", "relay-r"]);
  assert.deepEqual(result.keptNetworks.sort(), ["pi-egress-a", "pi-egress-r"]);
});

test("cleanSandboxResources strictly enforces label pi-plugin-cc=1 and preserves active resources without --all", () => {
  const fake = createFakeDockerState();
  // Active job A
  fake.networks.set("pi-egress-a", { name: "pi-egress-a", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-a" } });
  fake.containers.set("sb-a", { name: "sb-a", status: "Up 20s", image: "img", labels: { "pi-plugin-cc": "1" }, networks: new Set(["pi-egress-a"]) });
  fake.containers.set("relay-a", { name: "relay-a", status: "Up 20s", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-a" }, networks: new Set(["bridge", "pi-egress-a"]) });
  // Crashed/orphan job B (sandbox exited, relay still Up, network orphaned)
  fake.networks.set("pi-egress-b", { name: "pi-egress-b", internal: true, labels: { "pi-plugin-cc": "1", "pi-plugin-cc-job": "job-b" } });
  fake.containers.set("sb-b", { name: "sb-b", status: "Exited (137) 1m ago", image: "img", labels: { "pi-plugin-cc": "1" }, networks: new Set(["pi-egress-b"]) });
  fake.containers.set("relay-b", { name: "relay-b", status: "Up 1m", image: "img", labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay", "pi-plugin-cc-job": "job-b" }, networks: new Set(["bridge", "pi-egress-b"]) });
  // Unlabeled legacy & third-party resources (MUST survive even with --all)
  fake.networks.set("pi-egress-legacy", { name: "pi-egress-legacy", internal: true, labels: {} });
  fake.networks.set("third-party-net", { name: "third-party-net", internal: false, labels: { app: "other" } });
  fake.containers.set("unrelated-box", { name: "unrelated-box", status: "Exited (0) 2m ago", image: "alpine", labels: {}, networks: new Set(["third-party-net"]) });

  const soft = cleanSandboxResources({
    all: false,
    activeJobs: [{ id: "job-a", containerName: "sb-a", egressNetwork: "pi-egress-a", egressRelay: "relay-a" }],
    runDocker: fake.runDocker
  });
  assert.deepEqual(soft.removed, ["sb-b"]);
  assert.deepEqual(soft.removedRelays, ["relay-b"]);
  assert.deepEqual(soft.removedNetworks, ["pi-egress-b"]);
  assert.deepEqual(soft.live, ["sb-a"]);
  assert.deepEqual(soft.keptRelays, ["relay-a"]);
  assert.deepEqual(soft.keptNetworks, ["pi-egress-a"]);
  assert.equal(fake.networks.has("pi-egress-legacy"), true);
  assert.equal(fake.networks.has("third-party-net"), true);
  assert.equal(fake.containers.has("unrelated-box"), true);

  const hard = cleanSandboxResources({ all: true, activeJobs: [], runDocker: fake.runDocker });
  assert.deepEqual(hard.removed, ["sb-a"]);
  assert.deepEqual(hard.removedRelays, ["relay-a"]);
  assert.deepEqual(hard.removedNetworks, ["pi-egress-a"]);
  assert.equal(hard.killedLive, 1);
  // Unlabeled resources survive --all too ([D-09]).
  assert.equal(fake.networks.has("pi-egress-legacy"), true);
  assert.equal(fake.networks.has("third-party-net"), true);
  assert.equal(fake.containers.has("unrelated-box"), true);
});

test("PROP-05 stateful PBT: real awaitSandboxSlot + openEgressProxy + cleanupEgressForJob + cleanSandboxResources never exceed K slots and drain to 0", async () => {
  const { awaitSandboxSlot, normalizeSandbox } = await import("../plugins/pi/scripts/lib/sandbox.mjs");
  const prevTrace = process.env.WORKFLOW_TRACE;
  process.env.WORKFLOW_TRACE = "0";

  let seed = Number(process.env.PBT_SEED ?? 0x5f3759df) >>> 0;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const K = 2;
  const profileName = `pbt-prop05-${process.pid}-${Date.now()}`;
  const sandbox = normalizeSandbox({ mode: "docker", profileName, maxConcurrent: K, egress: { enabled: true, allow: ["pypi.org"] } });
  const fake = createFakeDockerState();
  fake.networks.set("pi-egress-unlabeled", { name: "pi-egress-unlabeled", internal: true, labels: {} });
  fake.networks.set("third-party-net", { name: "third-party-net", internal: false, labels: { app: "external" } });
  fake.containers.set("unlabeled-relay", { name: "unlabeled-relay", status: "Up 10m", image: "nginx", labels: {}, networks: new Set(["pi-egress-unlabeled"]) });

  const active = new Map();
  let nextId = 1;
  let cancelCount = 0;
  let orphanSweepCount = 0;
  const labeledNetCount = () => [...fake.networks.values()].filter((n) => n.labels[EGRESS_LABEL] === "1").length;
  const labeledRelayCount = () => [...fake.containers.values()].filter((c) => c.labels[EGRESS_LABEL] === "1" && c.labels[EGRESS_ROLE_LABEL] === EGRESS_RELAY_ROLE).length;

  try {
    for (let step = 0; step < 100; step += 1) {
      const r = nextRand();
      if (r < 0.45) {
        if (active.size < K) {
          // Ensure distinct Date.now() suffix in reserveSlot() within a single Node process.
          await new Promise((resolve) => setTimeout(resolve, 2));
          const slot = await awaitSandboxSlot(sandbox, { timeoutMs: 200, pollMs: 10 });
          const jobId = `pbt-job-${nextId++}`;
          const injectRelayFail = nextRand() < 0.2;
          const runDocker = injectRelayFail
            ? (cmd, args) => (args[0] === "create" ? { status: 1, stdout: "", stderr: "relay fail" } : fake.runDocker(cmd, args))
            : fake.runDocker;
          try {
            const egress = await openEgressProxy(sandbox, null, { jobId, runDocker });
            // Simulate running sandbox container attached to egress network.
            const sbName = `sb-${jobId}`;
            fake.runDocker("docker", ["create", "--name", sbName, "--label", "pi-plugin-cc=1", "--label", `pi-plugin-cc-job=${jobId}`]);
            fake.runDocker("docker", ["start", sbName]);
            active.set(jobId, { id: jobId, slot, egress, containerName: sbName, egressNetwork: egress.network, egressRelay: egress.relayContainer });
          } catch {
            slot.release();
          }
        } else {
          // Pool full: awaiting with 0ms timeout must reject and NOT create network or relay.
          const netsBefore = labeledNetCount();
          const relaysBefore = labeledRelayCount();
          await assert.rejects(awaitSandboxSlot(sandbox, { timeoutMs: 0, pollMs: 5 }));
          assert.equal(labeledNetCount(), netsBefore, `seed=${seed} step=${step}: wait timeout leaked network`);
          assert.equal(labeledRelayCount(), relaysBefore, `seed=${seed} step=${step}: wait timeout leaked relay`);
        }
      } else if (active.size > 0 && r < 0.62) {
        // Normal close
        const [jobId, entry] = [...active.entries()][0];
        active.delete(jobId);
        fake.runDocker("docker", ["rm", "-f", entry.containerName]);
        await entry.egress.close();
        entry.slot.release();
      } else if (active.size > 0 && r < 0.76) {
        // cancelJob path: remove sandbox, then cleanupEgressForJob strictly by job labels; egress.close() closes host listener idempotently.
        const [jobId, entry] = [...active.entries()][0];
        active.delete(jobId);
        fake.runDocker("docker", ["rm", "-f", entry.containerName]);
        cleanupEgressForJob({ jobId, networkName: entry.egressNetwork, relayName: entry.egressRelay }, fake.runDocker);
        assert.equal(fake.networks.has(entry.egressNetwork), false, `seed=${seed} step=${step}: cancelJob left network ${entry.egressNetwork}`);
        assert.equal(fake.containers.has(entry.egressRelay), false, `seed=${seed} step=${step}: cancelJob left relay ${entry.egressRelay}`);
        cancelCount += 1;
        await entry.egress.close();
        entry.slot.release();
      } else if (active.size > 0 && r < 0.88) {
        // Simulate SIGKILL: sandbox vanishes while relay+network remain orphaned until cleanSandboxResources runs.
        const [jobId, entry] = [...active.entries()][0];
        active.delete(jobId);
        fake.runDocker("docker", ["rm", "-f", entry.containerName]);
        const swept = cleanSandboxResources({ all: false, activeJobs: [...active.values()], runDocker: fake.runDocker });
        assert.equal(swept.removedRelays.includes(entry.egressRelay), true, `seed=${seed} step=${step}: cleanSandboxResources missed orphan relay ${entry.egressRelay}`);
        assert.equal(swept.removedNetworks.includes(entry.egressNetwork), true, `seed=${seed} step=${step}: cleanSandboxResources missed orphan network ${entry.egressNetwork}`);
        orphanSweepCount += 1;
        // Close host-side HTTP listener idempotently so no open handle keeps the runner alive.
        await entry.egress.close().catch(() => {});
        entry.slot.release();
      } else {
        cleanSandboxResources({ all: false, activeJobs: [...active.values()], runDocker: fake.runDocker });
      }

      assert.ok(active.size <= K, `seed=${seed} step=${step}: occupied slots ${active.size} > ${K}`);
      assert.ok(labeledNetCount() <= active.size, `seed=${seed} step=${step}: nets ${labeledNetCount()} > slots ${active.size}`);
      assert.ok(labeledRelayCount() <= active.size, `seed=${seed} step=${step}: relays ${labeledRelayCount()} > slots ${active.size}`);
      assert.equal(fake.networks.has("pi-egress-unlabeled"), true);
      assert.equal(fake.networks.has("third-party-net"), true);
      assert.equal(fake.containers.has("unlabeled-relay"), true);
    }

    assert.ok(cancelCount > 0, `seed=${seed}: expected cancelJob branch to run at least once`);
    assert.ok(orphanSweepCount > 0, `seed=${seed}: expected SIGKILL orphan sweep branch to run at least once`);

    for (const [jobId, entry] of active.entries()) {
      fake.runDocker("docker", ["rm", "-f", entry.containerName]);
      await entry.egress.close();
      entry.slot.release();
      active.delete(jobId);
    }
    cleanSandboxResources({ all: false, activeJobs: [], runDocker: fake.runDocker });
    assert.equal(labeledNetCount(), 0, `seed=${seed}: drained networks must be 0`);
    assert.equal(labeledRelayCount(), 0, `seed=${seed}: drained relays must be 0`);
    assert.equal(fake.networks.has("pi-egress-unlabeled"), true);
    assert.equal(fake.networks.has("third-party-net"), true);
    assert.equal(fake.containers.has("unlabeled-relay"), true);
  } finally {
    for (const entry of active.values()) {
      await entry.egress.close().catch(() => {});
      entry.slot.release();
    }
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
  }
});

test("B-10/B-11/B-16: cleanSandboxResources fails closed on inspect failure, warns on network rm failure, and resists comma-label spoofing", async () => {
  // 1. B-10: transient inspect failure keeps live/starting relay and network instead of deleting them.
  const fake = createFakeDockerState();
  fake.networks.set("pi-egress-net", { name: "pi-egress-net", internal: true, labels: { "pi-plugin-cc": "1" } });
  fake.containers.set("relay-unlabeled-job", {
    name: "relay-unlabeled-job",
    status: "Up 10s",
    image: "img",
    labels: { "pi-plugin-cc": "1", "pi-plugin-cc-role": "egress-relay" },
    networks: new Set(["bridge", "pi-egress-net"])
  });
  // 2. B-16: unrelated label containing `,pi-plugin-cc-role=egress-relay` must NOT classify sandbox as relay.
  fake.containers.set("sb-spoof", {
    name: "sb-spoof",
    status: "Exited (0) 1m ago",
    image: "img",
    labels: { "pi-plugin-cc": "1", note: "ok,pi-plugin-cc-role=egress-relay" },
    networks: new Set(["bridge"])
  });
  const flakyDocker = (cmd, args) => {
    if (args[0] === "inspect" && args.includes("{{json .NetworkSettings.Networks}}") && args.at(-1) === "relay-unlabeled-job") {
      return { status: 1, stdout: "", stderr: "transient inspect failure" };
    }
    if (args[0] === "network" && args[1] === "inspect" && args.includes("{{json .Containers}}") && args.at(-1) === "pi-egress-net") {
      return { status: 1, stdout: "", stderr: "transient network inspect failure" };
    }
    return fake.runDocker(cmd, args);
  };
  const res = cleanSandboxResources({ all: false, activeJobs: [], runDocker: flakyDocker });
  assert.deepEqual(res.removed, ["sb-spoof"], "spoofed comma label must still be classified as sandbox container");
  assert.deepEqual(res.removedRelays, []);
  assert.deepEqual(res.removedNetworks, []);
  assert.deepEqual(res.keptRelays, ["relay-unlabeled-job"]);
  assert.deepEqual(res.keptNetworks, ["pi-egress-net"]);

  // 3. B-11: openEgressProxy.close warns (and retries once) when docker network rm persistently fails while network exists.
  const prevTrace = process.env.WORKFLOW_TRACE;
  process.env.WORKFLOW_TRACE = "0";
  const warnings = [];
  const fakeClose = createFakeDockerState();
  let rmAttempts = 0;
  const stickyNetDocker = (cmd, args) => {
    if (args[0] === "network" && args[1] === "rm") {
      rmAttempts += 1;
      return { status: 1, stdout: "", stderr: "active endpoints" };
    }
    return fakeClose.runDocker(cmd, args);
  };
  try {
    const egress = await openEgressProxy(
      { mode: "docker", egress: { enabled: true, allow: ["pypi.org"] } },
      (ev) => warnings.push(ev.message),
      { jobId: "sticky-net", runDocker: stickyNetDocker }
    );
    await egress.close();
    assert.equal(rmAttempts, 2, "must retry network rm once when network still exists");
    assert.ok(warnings.some((m) => /Failed to remove egress Docker network/.test(m)));
  } finally {
    if (prevTrace === undefined) delete process.env.WORKFLOW_TRACE;
    else process.env.WORKFLOW_TRACE = prevTrace;
  }
});
