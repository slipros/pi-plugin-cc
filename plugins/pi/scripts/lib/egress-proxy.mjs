import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { URL } from "node:url";

import { PROXY_BIND_ADDRESS } from "./proxy-bind.mjs";
import { emitWorkflowSpan, resolveTraceContext } from "./workflow-trace.mjs";

export const DEFAULT_EGRESS_NETWORK_PREFIX = "pi-egress";
export const DEFAULT_EGRESS_ALIAS = "egress-proxy";
export const DEFAULT_EGRESS_PORT = 3128;
const DEFAULT_RELAY_IMAGE = "pi-plugin-sandbox:latest";
const MAX_BLOCKED_LOG = 50;
const EXTERNAL_TIMEOUT_MS = 300_000;
const LOCAL_TUNNEL_TIMEOUT_MS = 600_000;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

const PRIVATE_IP_BLOCKLIST = new net.BlockList();
// IPv4 private, loopback, link-local, CGNAT, multicast, reserved, unspecified.
PRIVATE_IP_BLOCKLIST.addSubnet("0.0.0.0", 8, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("192.0.0.0", 24, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("224.0.0.0", 4, "ipv4");
PRIVATE_IP_BLOCKLIST.addSubnet("240.0.0.0", 4, "ipv4");
// IPv6 unspecified, loopback, IPv4-compatible, NAT64, discard, Teredo, 6to4, ULA, link/site-local, multicast.
PRIVATE_IP_BLOCKLIST.addAddress("::", "ipv6");
PRIVATE_IP_BLOCKLIST.addAddress("::1", "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("::", 96, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("64:ff9b::", 96, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("64:ff9b:1::", 48, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("100::", 64, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("2001::", 32, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("2002::", 16, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("fc00::", 7, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("fe80::", 10, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("fec0::", 10, "ipv6");
PRIVATE_IP_BLOCKLIST.addSubnet("ff00::", 8, "ipv6");

function normalizeHost(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

function parsePort(raw) {
  if (raw == null || raw === "") {
    return null;
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return null;
  }
  const n = Number.parseInt(str, 10);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/**
 * Checks whether an IPv4 or IPv6 address (including expanded and IPv4-mapped
 * forms) belongs to a private, loopback, link-local, CGNAT, or transition range.
 */
export function isPrivateIp(ip) {
  const clean = normalizeHost(ip);
  if (!clean) {
    return true;
  }
  const family = net.isIP(clean);
  if (family === 4) {
    return PRIVATE_IP_BLOCKLIST.check(clean, "ipv4");
  }
  if (family === 6) {
    // Expand IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or 0:0:0:0:0:ffff:7f00:1)
    // and check the embedded IPv4 address directly via BlockList.
    const mapped = extractMappedIpv4(clean);
    if (mapped) {
      return PRIVATE_IP_BLOCKLIST.check(mapped, "ipv4");
    }
    return PRIVATE_IP_BLOCKLIST.check(clean, "ipv6");
  }
  return true;
}

function expandIpv6Groups(ip) {
  const [head, tail] = ip.split("::");
  const headParts = head ? head.split(":").filter(Boolean) : [];
  const tailParts = tail != null ? tail.split(":").filter(Boolean) : [];
  const groups = [];
  for (const part of headParts) {
    if (part.includes(".")) {
      const oct = part.split(".").map((n) => Number.parseInt(n, 10));
      groups.push(((oct[0] << 8) | oct[1]).toString(16), ((oct[2] << 8) | oct[3]).toString(16));
    } else {
      groups.push(part);
    }
  }
  const tailGroups = [];
  for (const part of tailParts) {
    if (part.includes(".")) {
      const oct = part.split(".").map((n) => Number.parseInt(n, 10));
      tailGroups.push(((oct[0] << 8) | oct[1]).toString(16), ((oct[2] << 8) | oct[3]).toString(16));
    } else {
      tailGroups.push(part);
    }
  }
  const missing = 8 - groups.length - tailGroups.length;
  if (missing < 0) return null;
  const full = [...groups, ...new Array(missing).fill("0"), ...tailGroups];
  if (full.length !== 8) return null;
  return full.map((g) => Number.parseInt(g, 16));
}

function extractMappedIpv4(ipv6) {
  const groups = expandIpv6Groups(ipv6);
  if (!groups) return null;
  const isMapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (!isMapped) return null;
  const a = (groups[6] >> 8) & 0xff;
  const b = groups[6] & 0xff;
  const c = (groups[7] >> 8) & 0xff;
  const d = groups[7] & 0xff;
  return `${a}.${b}.${c}.${d}`;
}

function parseConnectTarget(raw) {
  const str = String(raw ?? "").trim();
  if (!str) return { host: "", port: null };
  if (str.startsWith("[")) {
    const close = str.indexOf("]");
    if (close === -1) return { host: "", port: null };
    const host = str.slice(1, close);
    const rest = str.slice(close + 1);
    if (!rest) return { host, port: 443 };
    if (!rest.startsWith(":")) return { host: "", port: null };
    return { host, port: parsePort(rest.slice(1)) };
  }
  const colon = str.lastIndexOf(":");
  if (colon === -1) return { host: str, port: 443 };
  return { host: str.slice(0, colon), port: parsePort(str.slice(colon + 1)) };
}

function stripHopByHop(headers) {
  const out = {};
  const connectionTokens = new Set(
    String(headers.connection ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Parses a single allowlist pattern: `example.com`, `*.example.com`,
 * `example.com:8443`, or `host.docker.internal:5000`.
 */
export function parseAllowEntry(entry) {
  const raw = String(entry ?? "").trim();
  if (!raw) {
    return null;
  }
  let hostPart = raw;
  let port = null;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return null;
    hostPart = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (rest) {
      if (!rest.startsWith(":")) return null;
      port = parsePort(rest.slice(1));
      if (port == null) return null;
    }
  } else {
    const colon = raw.lastIndexOf(":");
    if (colon !== -1 && raw.indexOf(":") === colon) {
      port = parsePort(raw.slice(colon + 1));
      if (port == null) return null;
      hostPart = raw.slice(0, colon);
    }
  }
  const host = normalizeHost(hostPart);
  if (!host) {
    return null;
  }
  if (host.startsWith("*.")) {
    const suffix = host.slice(2);
    if (!suffix || suffix.includes("*")) return null;
    return { kind: "wildcard", suffix, port };
  }
  if (host.includes("*")) {
    return null;
  }
  return { kind: "exact", host, port };
}

function matchesRule(host, port, rule) {
  if (rule.port != null && rule.port !== port) {
    return false;
  }
  if (rule.kind === "exact") {
    return host === rule.host;
  }
  if (rule.kind === "wildcard") {
    return host === rule.suffix || host.endsWith(`.${rule.suffix}`);
  }
  return false;
}

/**
 * Extracts and normalizes the egress policy from a resolved sandbox object.
 * Returns null when egress enforcement is not enabled.
 */
export function activeEgressPolicy(sandbox) {
  const egress = sandbox?.egress;
  if (!egress || typeof egress !== "object" || egress.enabled === false) {
    return null;
  }
  const allow = Array.isArray(egress.allow)
    ? egress.allow.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const allowLocalPorts = Array.isArray(egress.allowLocalPorts)
    ? egress.allowLocalPorts.map((p) => parsePort(p)).filter((p) => p != null)
    : [];
  const network = typeof egress.network === "string" && egress.network.trim()
    ? egress.network.trim()
    : null;
  const relayImage = typeof egress.relayImage === "string" && egress.relayImage.trim()
    ? egress.relayImage.trim()
    : DEFAULT_RELAY_IMAGE;
  return {
    allow,
    allowLocalPorts: [...new Set(allowLocalPorts)],
    network,
    relayImage
  };
}

function isLocalHostAlias(host) {
  return host === "host.docker.internal";
}

/**
 * Evaluates whether a destination (host, port) is allowed by the policy.
 * Returns `{ allowed: true, targetHost, localHost }` or `{ allowed: false, reason }`.
 */
export function checkEgressTarget(rawHost, rawPort, { allow = [], allowLocalPorts = [], extraHostPorts = [] } = {}) {
  const host = normalizeHost(rawHost);
  const port = parsePort(rawPort);
  if (!host || port == null) {
    return { allowed: false, reason: "invalid destination" };
  }
  const rules = allow.map(parseAllowEntry).filter(Boolean);

  if (isLocalHostAlias(host)) {
    const localPorts = new Set([...allowLocalPorts, ...extraHostPorts].map(parsePort).filter((p) => p != null));
    // Never let a wildcard rule (e.g. `*.docker.internal`) open arbitrary host ports.
    const explicitLocalRule = rules.some((r) => r.kind === "exact" && r.host === host && r.port === port);
    if (localPorts.has(port) || explicitLocalRule) {
      return { allowed: true, targetHost: "127.0.0.1", localHost: true };
    }
    return { allowed: false, reason: `host port ${port} not in allowLocalPorts` };
  }

  const matched = rules.some((r) => matchesRule(host, port, r));
  if (!matched) {
    return { allowed: false, reason: "not in egress allowlist" };
  }
  if (net.isIP(host) && isPrivateIp(host)) {
    const exactMatch = rules.some((r) => r.kind === "exact" && r.host === host && (r.port == null || r.port === port));
    if (!exactMatch) {
      return { allowed: false, reason: "private IP blocked" };
    }
  }
  return { allowed: true, targetHost: host, localHost: false };
}

async function resolveSafeAddress(host) {
  if (net.isIP(host)) {
    return host;
  }
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length) {
    throw new Error(`DNS returned no records for ${host}`);
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      const err = new Error(`resolved to private IP ${rec.address}`);
      err.code = "EGRESS_PRIVATE_IP";
      throw err;
    }
  }
  return records[0].address;
}

/**
 * Starts a run-scoped HTTP + CONNECT egress allowlist proxy on the host.
 */
export async function startEgressProxy({
  allow = [],
  allowLocalPorts = [],
  extraHostPorts = [],
  onWarning = null,
  bindAddress = PROXY_BIND_ADDRESS,
  resolveHost = resolveSafeAddress,
  jobId = null
} = {}) {
  let allowedCount = 0;
  let blockedCount = 0;
  const blockedHosts = new Set();
  const trace = resolveTraceContext(jobId);

  function recordBlocked(host, port, reason) {
    blockedCount += 1;
    const key = `${host}:${port}`;
    if (blockedHosts.size < MAX_BLOCKED_LOG) {
      blockedHosts.add(`${key} (${reason})`);
    }
    try {
      onWarning?.(`Egress proxy blocked ${key}: ${reason}`);
    } catch {
      // Never let a warning callback break request handling.
    }
    emitWorkflowSpan({
      component: "egress_proxy",
      op: "block",
      status: "blocked",
      traceId: trace.traceId,
      parentSpanId: trace.parentSpanId,
      error: reason,
      attrs: { job_id: jobId || "", host, port, reason, error_kind: "egress_blocked" }
    });
  }

  function evaluate(host, port) {
    return checkEgressTarget(host, port, { allow, allowLocalPorts, extraHostPorts });
  }

  const server = http.createServer(async (req, res) => {
    let upstream = null;
    req.on("error", () => upstream?.destroy());
    res.on("close", () => {
      if (!res.writableEnded) {
        upstream?.destroy();
      }
    });

    let parsed;
    try {
      parsed = new URL(req.url ?? "");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad proxy request URL\n");
      return;
    }
    if (parsed.protocol !== "http:") {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Only http:// proxy URLs are supported outside CONNECT\n");
      return;
    }
    if (parsed.username || parsed.password) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Userinfo in proxy URL is not allowed\n");
      return;
    }
    const host = parsed.hostname;
    const port = parsePort(parsed.port) ?? 80;
    const decision = evaluate(host, port);
    if (!decision.allowed) {
      recordBlocked(host, port, decision.reason);
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end(`Blocked by egress proxy: ${decision.reason}\n`);
      return;
    }
    let connectHost = decision.targetHost;
    if (!decision.localHost && !net.isIP(connectHost)) {
      try {
        connectHost = await resolveHost(connectHost);
      } catch (err) {
        recordBlocked(host, port, err instanceof Error ? err.message : String(err));
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Blocked by egress proxy: DNS policy check failed\n");
        return;
      }
    }
    allowedCount += 1;
    const headers = stripHopByHop(req.headers);
    headers.host = parsed.host;
    upstream = http.request(
      {
        host: connectHost,
        port,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers,
        timeout: decision.localHost ? LOCAL_TUNNEL_TIMEOUT_MS : EXTERNAL_TIMEOUT_MS
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, stripHopByHop(upRes.headers));
        upRes.pipe(res);
      }
    );
    upstream.on("error", (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(`Upstream error: ${err.message}\n`);
    });
    upstream.on("timeout", () => upstream?.destroy(new Error("upstream timeout")));
    req.pipe(upstream);
  });

  server.on("connect", async (req, clientSocket, head) => {
    let upstream = null;
    clientSocket.on("error", () => upstream?.destroy());

    const { host, port } = parseConnectTarget(req.url);
    const decision = evaluate(host, port);
    if (!decision.allowed) {
      recordBlocked(host, port ?? 0, decision.reason);
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nBlocked by egress proxy\n");
      }
      clientSocket.destroy();
      return;
    }
    let connectHost = decision.targetHost;
    if (!decision.localHost && !net.isIP(connectHost)) {
      try {
        connectHost = await resolveHost(connectHost);
      } catch (err) {
        recordBlocked(host, port, err instanceof Error ? err.message : String(err));
        if (!clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nBlocked by egress proxy\n");
        }
        clientSocket.destroy();
        return;
      }
    }
    if (clientSocket.destroyed) {
      return;
    }
    allowedCount += 1;
    const timeoutMs = decision.localHost ? LOCAL_TUNNEL_TIMEOUT_MS : EXTERNAL_TIMEOUT_MS;
    upstream = net.connect(port, connectHost, () => {
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.setTimeout(timeoutMs, () => upstream?.destroy());
    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        clientSocket.destroy();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bindAddress, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  server.unref();

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    url: `http://${bindAddress}:${port}`,
    stats: () => ({
      allowed: allowedCount,
      blocked: blockedCount,
      blockedHosts: [...blockedHosts]
    }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      })
  };
}

export function verifyInternalNetwork(networkName, runDocker = spawnSync) {
  const inspect = runDocker(
    "docker",
    ["network", "inspect", "--format", "{{.Internal}}", networkName],
    { encoding: "utf8" }
  );
  if (inspect.status !== 0) {
    return { exists: false, internal: false };
  }
  return { exists: true, internal: String(inspect.stdout ?? "").trim() === "true" };
}

function ensureInternalNetwork(networkName) {
  const info = verifyInternalNetwork(networkName);
  if (info.exists) {
    if (!info.internal) {
      throw new Error(`Docker network ${networkName} exists but is NOT --internal; refusing to attach agent.`);
    }
    return false;
  }
  const create = spawnSync("docker", ["network", "create", "--internal", networkName], {
    encoding: "utf8"
  });
  if (create.status !== 0) {
    throw new Error(`docker network create --internal ${networkName} failed: ${create.stderr?.trim() || create.stdout?.trim()}`);
  }
  return true;
}

function removeNetwork(networkName) {
  spawnSync("docker", ["network", "rm", networkName], { stdio: "ignore" });
}

function runSuffix(jobId) {
  const rand = crypto.randomBytes(4).toString("hex");
  if (!jobId) {
    return `${process.pid}-${rand}`;
  }
  const clean = String(jobId).replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 23);
  return `${clean}-${rand}`;
}

function startEgressRelay({ network, alias = DEFAULT_EGRESS_ALIAS, targetPort, image = DEFAULT_RELAY_IMAGE, suffix }) {
  const containerName = `pi-egress-relay-${suffix}`;
  // Bind strictly inside the internal network interface so sibling containers on
  // the default `bridge` network cannot reach this run's egress proxy or its
  // host/credential/git ports.
  const relayScript = `
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
function pickInternalIp() {
  // Determine which interface carries the default route (bridge) via
  // /proc/net/route; Docker may order eth0/eth1 arbitrarily when starting a
  // dual-homed container, so name-based filtering ("!== eth0") can bind the
  // wrong interface and cause ECONNREFUSED on the internal network IP.
  let bridgeIface = "";
  try {
    const routes = fs.readFileSync("/proc/net/route", "utf8").split("\\n").slice(1);
    for (const line of routes) {
      const cols = line.trim().split(/\\s+/);
      if (cols.length >= 2 && cols[1] === "00000000") {
        bridgeIface = cols[0];
        break;
      }
    }
  } catch {}
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (name === "lo" || name === bridgeIface) continue;
    const v4 = (addrs || []).find((a) => a.family === "IPv4" && !a.internal);
    if (v4) candidates.push({ name, address: v4.address });
  }
  if (candidates.length === 1) return candidates[0].address;
  if (candidates.length > 1) return candidates[0].address;
  return "";
}
const bindIp = pickInternalIp();
if (!bindIp) { console.error("internal network interface not found"); process.exit(1); }
const server = net.createServer((client) => {
  const upstream = net.connect(${targetPort}, "host.docker.internal");
  client.setTimeout(${LOCAL_TUNNEL_TIMEOUT_MS}, () => client.destroy());
  upstream.setTimeout(${LOCAL_TUNNEL_TIMEOUT_MS}, () => upstream.destroy());
  client.pipe(upstream);
  upstream.pipe(client);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
});
server.on("error", (err) => { console.error(err.message); process.exit(1); });
server.listen(${DEFAULT_EGRESS_PORT}, bindIp, () => {
  try { fs.writeFileSync("/tmp/relay.ready", "ok"); } catch {}
});
process.on("SIGTERM", () => process.exit(0));
`;

  // Create first (attached to bridge for host.docker.internal), then connect to
  // the per-run internal network so we know its exact internal IP before starting.
  const create = spawnSync(
    "docker",
    [
      "create",
      "--rm",
      "--init",
      "--name",
      containerName,
      "--label",
      "pi-plugin-cc=1",
      "--label",
      "pi-plugin-cc-role=egress-relay",
      "--cap-drop=ALL",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=8m",
      "--pids-limit=64",
      "--memory=128m",
      "--network",
      "bridge",
      "--entrypoint",
      "sh",
      image,
      "-c",
      `node -e '${relayScript.replace(/'/g, "'\\''")}'`
    ],
    { encoding: "utf8" }
  );
  if (create.status !== 0) {
    throw new Error(`Failed to create egress relay container: ${create.stderr?.trim() || create.stdout?.trim()}`);
  }
  const connect = spawnSync(
    "docker",
    ["network", "connect", "--alias", alias, network, containerName],
    { encoding: "utf8" }
  );
  if (connect.status !== 0) {
    spawnSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    throw new Error(`Failed to attach egress relay to ${network}: ${connect.stderr?.trim() || connect.stdout?.trim()}`);
  }
  const start = spawnSync("docker", ["start", containerName], { encoding: "utf8" });
  if (start.status !== 0) {
    spawnSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    throw new Error(`Failed to start egress relay container: ${start.stderr?.trim() || start.stdout?.trim()}`);
  }
  // Wait for the relay server to actually bind and write /tmp/relay.ready so
  // the agent container never races the relay with ECONNREFUSED on first call.
  const readyDeadline = Date.now() + 5000;
  let relayReady = false;
  while (Date.now() < readyDeadline) {
    const probe = spawnSync("docker", ["exec", containerName, "test", "-f", "/tmp/relay.ready"], {
      stdio: "ignore"
    });
    if (probe.status === 0) {
      relayReady = true;
      break;
    }
    const state = spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", containerName], {
      encoding: "utf8"
    });
    if (state.status !== 0 || state.stdout.trim() !== "true") {
      break;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  if (!relayReady) {
    spawnSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    throw new Error(`Egress relay container ${containerName} failed to become ready on port ${DEFAULT_EGRESS_PORT}`);
  }
  return {
    containerName,
    proxyUrl: `http://${alias}:${DEFAULT_EGRESS_PORT}`,
    close: () => {
      spawnSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    }
  };
}

function portFromUrl(urlString) {
  try {
    const u = new URL(urlString);
    return parsePort(u.port) ?? (u.protocol === "https:" ? 443 : 80);
  } catch {
    return null;
  }
}

/**
 * Starts the host egress allowlist proxy, creates a dedicated `--internal`
 * Docker network for this run (unless a pre-created internal network name is
 * explicitly specified), and spawns a hardened dual-homed relay container so
 * the isolated agent can reach only allowed domains plus the run's proxies and
 * configured local ports.
 */
export async function openEgressProxy(
  sandbox,
  onProgress,
  { credentialProxy = null, gitProxy = null, jobId = null, extraAllowHosts = [] } = {}
) {
  if (!sandbox || sandbox.mode === "none" || sandbox === false) {
    return null;
  }
  const policy = activeEgressPolicy(sandbox);
  if (!policy) {
    return null;
  }
  const allowSet = new Set(policy.allow);
  for (const raw of extraAllowHosts ?? []) {
    const host = normalizeHost(raw);
    if (host) {
      allowSet.add(host);
    }
  }
  const effectiveAllow = [...allowSet];
  const suffix = runSuffix(jobId);
  const perRunNetwork = !policy.network;
  const networkName = policy.network || `${DEFAULT_EGRESS_NETWORK_PREFIX}-${suffix}`;
  const extraHostPorts = [];
  if (credentialProxy?.url) {
    const p = portFromUrl(credentialProxy.url);
    if (p) extraHostPorts.push(p);
  }
  if (gitProxy?.port) {
    extraHostPorts.push(gitProxy.port);
  }

  const proxy = await startEgressProxy({
    allow: effectiveAllow,
    allowLocalPorts: policy.allowLocalPorts,
    extraHostPorts,
    jobId,
    onWarning: (message) => onProgress?.({ phase: "working", message })
  });
  let createdNetwork = false;
  let relay = null;
  try {
    createdNetwork = ensureInternalNetwork(networkName);
    relay = startEgressRelay({
      network: networkName,
      alias: DEFAULT_EGRESS_ALIAS,
      targetPort: proxy.port,
      image: policy.relayImage || sandbox.image || DEFAULT_RELAY_IMAGE,
      suffix
    });
  } catch (err) {
    relay?.close();
    if (createdNetwork && perRunNetwork) {
      removeNetwork(networkName);
    }
    await proxy.close();
    throw err;
  }
  try {
    onProgress?.({
      phase: "starting",
      message: `Egress allowlist active: network ${networkName} via ${relay.proxyUrl} (${effectiveAllow.length} domain rule(s), ${policy.allowLocalPorts.length} local port(s)).`
    });
  } catch {
    // Do not leak relay/network if progress callback throws.
  }
  const trace = resolveTraceContext(jobId);
  return {
    network: networkName,
    proxyUrl: relay.proxyUrl,
    port: proxy.port,
    stats: proxy.stats,
    close: async () => {
      const s = proxy.stats();
      emitWorkflowSpan({
        component: "egress_proxy",
        op: "summary",
        status: s.blocked > 0 ? "blocked" : "ok",
        traceId: trace.traceId,
        parentSpanId: trace.parentSpanId,
        attrs: {
          job_id: jobId || "",
          network: networkName,
          allowed: s.allowed,
          blocked: s.blocked,
          blocked_hosts: s.blockedHosts.slice(0, 10)
        }
      });
      relay?.close();
      if (createdNetwork && perRunNetwork) {
        removeNetwork(networkName);
      }
      await proxy.close();
    }
  };
}

/**
 * Returns a copy of `sandbox` wired to run inside the isolated `--internal`
 * network with HTTP/HTTPS proxy env vars pointing at the egress relay.
 */
export function withEgressProxy(sandbox, egress) {
  if (!egress) {
    return sandbox;
  }
  const noProxy = "localhost,127.0.0.1,::1";
  const env = [
    ...(sandbox.env ?? []).filter((entry) => !/^(HTTP_PROXY|HTTPS_PROXY|http_proxy|https_proxy|ALL_PROXY|all_proxy|NO_PROXY|no_proxy)=/.test(entry)),
    `HTTP_PROXY=${egress.proxyUrl}`,
    `HTTPS_PROXY=${egress.proxyUrl}`,
    `http_proxy=${egress.proxyUrl}`,
    `https_proxy=${egress.proxyUrl}`,
    `NO_PROXY=${noProxy}`,
    `no_proxy=${noProxy}`
  ];
  return {
    ...sandbox,
    network: egress.network,
    env,
    egressProxy: {
      network: egress.network,
      proxyUrl: egress.proxyUrl
    }
  };
}
