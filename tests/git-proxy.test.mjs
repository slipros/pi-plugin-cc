/**
 * Run: npm test — or node --test tests/git-proxy.test.mjs
 *
 * The upstream here is a local server standing in for a forge: what matters is
 * which requests reach it, and with which credential.
 */

import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { activeGitProxy, gitProxyConfig, resolveGitProxyHosts, startGitProxy } from "../plugins/pi/scripts/lib/git-proxy.mjs";
import { PROXY_BIND_ADDRESS } from "../plugins/pi/scripts/lib/proxy-bind.mjs";
import { buildDockerRunArgs } from "../plugins/pi/scripts/lib/sandbox.mjs";

const REAL_TOKEN = "forge-secret-token";

async function startUpstream(handler) {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    if (handler) {
      handler(request, response);
      return;
    }
    response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    response.end("refs");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, seen, origin: `http://127.0.0.1:${server.address().port}` };
}

async function withProxy({ handler = null, spec = {} } = {}, body) {
  const upstream = await startUpstream(handler);
  const proxy = await startGitProxy({
    hosts: { "forge.test": { upstream: upstream.origin, user: "oauth2", token: REAL_TOKEN, ...spec } }
  });
  // The container reaches the proxy through the host gateway; a test reaches the
  // same listener on loopback.
  const base = proxy.url.replace("host.docker.internal", "127.0.0.1");
  try {
    return await body({ proxy, upstream, base });
  } finally {
    await proxy.close();
    upstream.server.close();
  }
}

function authHeader(token) {
  return `Basic ${Buffer.from(`git:${token}`, "utf8").toString("base64")}`;
}

async function call(base, path, { token, method = "GET", body: payload = null } = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: token === undefined ? {} : { authorization: authHeader(token) },
    body: payload,
    redirect: "manual"
  });
}

test("a request without credentials is challenged, so git offers its token", async () => {
  await withProxy({}, async ({ base }) => {
    const response = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: undefined });
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate") ?? "", /^Basic/);
  });
});

test("a wrong run token never reaches the upstream", async () => {
  await withProxy({}, async ({ base, upstream }) => {
    const response = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: "wrong" });
    assert.equal(response.status, 403);
    assert.equal(upstream.seen.length, 0);
  });
});

test("fetch is forwarded with the real credential, which the container never held", async () => {
  await withProxy({}, async ({ base, proxy, upstream }) => {
    const response = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(response.status, 200);
    assert.equal(upstream.seen.length, 1);

    const [request] = upstream.seen;
    assert.equal(request.url, "/repo.git/info/refs?service=git-upload-pack");
    const decoded = Buffer.from(request.authorization.replace(/^Basic\s+/, ""), "base64").toString("utf8");
    assert.equal(decoded, `oauth2:${REAL_TOKEN}`);
    assert.notEqual(decoded, `git:${proxy.token}`);
  });
});

test("upload-pack POST is forwarded body and all", async () => {
  await withProxy({}, async ({ base, proxy, upstream }) => {
    const response = await call(base, "/forge.test/repo.git/git-upload-pack", {
      token: proxy.token,
      method: "POST",
      body: "0032want cafebabe\n"
    });
    assert.equal(response.status, 200);
    assert.equal(upstream.seen.at(-1).url, "/repo.git/git-upload-pack");
  });
});

test("a chunked advertisement arrives intact, not double-encoded", async () => {
  // A forge that streams its ref advertisement sends transfer-encoding: chunked.
  // Copying that header onto our own response makes node frame the body a second
  // time, and git rejects the result with "expected flush after ref listing".
  const payload = "001e# service=git-upload-pack\n0000" + "0".repeat(4096);
  const handler = (request, response) => {
    response.writeHead(200, {
      "content-type": "application/x-git-upload-pack-advertisement",
      "transfer-encoding": "chunked"
    });
    response.write(payload.slice(0, 100));
    response.end(payload.slice(100));
  };
  await withProxy({ handler }, async ({ base, proxy }) => {
    const response = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), payload);
  });
});

test("push is refused at both of its steps, before any credential is attached", async () => {
  await withProxy({}, async ({ base, proxy, upstream }) => {
    const advertisement = await call(base, "/forge.test/repo.git/info/refs?service=git-receive-pack", {
      token: proxy.token
    });
    assert.equal(advertisement.status, 403);

    const push = await call(base, "/forge.test/repo.git/git-receive-pack", { token: proxy.token, method: "POST" });
    assert.equal(push.status, 403);
    assert.equal(upstream.seen.length, 0);
  });
});

test("allowPush opens the write path for a forge that asks for it", async () => {
  await withProxy({ spec: { allowPush: true } }, async ({ base, proxy, upstream }) => {
    const push = await call(base, "/forge.test/repo.git/git-receive-pack", { token: proxy.token, method: "POST" });
    assert.equal(push.status, 200);
    assert.equal(upstream.seen.at(-1).url, "/repo.git/git-receive-pack");
  });
});

test("dumb-HTTP fetch and unknown paths do not reach the upstream", async () => {
  await withProxy({}, async ({ base, proxy, upstream }) => {
    const dumb = await call(base, "/forge.test/repo.git/objects/info/packs", { token: proxy.token });
    assert.equal(dumb.status, 403);

    const bare = await call(base, "/forge.test/repo.git/info/refs", { token: proxy.token });
    assert.equal(bare.status, 400);
    assert.equal(upstream.seen.length, 0);
  });
});

test("only configured hosts resolve, and traversal does not escape the prefix", async () => {
  await withProxy({}, async ({ base, proxy, upstream }) => {
    const elsewhere = await call(base, "/evil.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(elsewhere.status, 400);

    const traversal = await call(base, "/forge.test/../evil/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.ok(traversal.status >= 400);
    assert.equal(upstream.seen.length, 0);
  });
});

test("a redirect to another host is refused, not relayed", async () => {
  const handler = (request, response) => {
    response.writeHead(302, { location: "https://elsewhere.test/repo.git/info/refs" });
    response.end();
  };
  await withProxy({ handler }, async ({ base, proxy }) => {
    const response = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("location"), null);
  });
});

test("a redirect to the same forge comes back as a path on the proxy", async () => {
  // What GitLab answers to the `.git`-less URL `go` probes.
  const handler = (request, response) => {
    if (request.url.startsWith("/repo/")) {
      const upstream = `http://127.0.0.1:${request.socket.localPort}`;
      response.writeHead(301, { location: `${upstream}/repo.git/info/refs?service=git-upload-pack` });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    response.end("refs");
  };
  await withProxy({ handler }, async ({ base, proxy, upstream }) => {
    const response = await call(base, "/forge.test/repo/info/refs?service=git-upload-pack", { token: proxy.token });
    // The hop is invisible to the client: it gets the canonical answer, not a
    // redirect it would have to re-authenticate against.
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "refs");
    assert.equal(upstream.seen.at(-1).url, "/repo.git/info/refs?service=git-upload-pack");
  });
});

test("a canonicalised path is remembered for the POST that follows", async () => {
  // GitLab redirects `…/repo/info/refs` to `…/repo.git/…` and then answers the
  // POST at the un-canonical path with 422 — git derives it from the URL it was
  // given, not from where the advertisement landed.
  const handler = (request, response) => {
    if (!request.url.startsWith("/repo.git/")) {
      const upstream = `http://127.0.0.1:${request.socket.localPort}`;
      response.writeHead(301, { location: `${upstream}/repo.git${request.url.slice("/repo".length)}` });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
    response.end("pack");
  };
  await withProxy({ handler }, async ({ base, proxy, upstream }) => {
    const advertisement = await call(base, "/forge.test/repo/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(advertisement.status, 200);

    const negotiation = await call(base, "/forge.test/repo/git-upload-pack", {
      token: proxy.token,
      method: "POST",
      body: "0032want cafebabe\n"
    });
    assert.equal(negotiation.status, 200);
    assert.equal(upstream.seen.at(-1).url, "/repo.git/git-upload-pack");
    // The POST is not redirected: it reached the canonical path on the first try.
    assert.equal(upstream.seen.filter((entry) => entry.url === "/repo/git-upload-pack").length, 0);
  });
});

test("a redirect cannot smuggle push past the gate", async () => {
  const handler = (request, response) => {
    const upstream = `http://127.0.0.1:${request.socket.localPort}`;
    response.writeHead(301, { location: `${upstream}/repo.git/info/refs?service=git-receive-pack` });
    response.end();
  };
  await withProxy({ handler }, async ({ base, proxy, upstream }) => {
    const response = await call(base, "/forge.test/repo/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(response.status, 502);
    assert.equal(upstream.seen.filter((entry) => entry.url.includes("receive-pack")).length, 0);
  });
});

test("a redirect loop ends, and does not hold the client forever", async () => {
  const handler = (request, response) => {
    const upstream = `http://127.0.0.1:${request.socket.localPort}`;
    response.writeHead(302, { location: `${upstream}/repo.git/info/refs?service=git-upload-pack&n=${Math.random()}` });
    response.end();
  };
  await withProxy({ handler }, async ({ base, proxy, upstream }) => {
    const response = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(response.status, 502);
    assert.ok(upstream.seen.length <= 5, `hops: ${upstream.seen.length}`);
  });
});

test("the token dies with the run", async () => {
  const upstream = await startUpstream();
  const proxy = await startGitProxy({
    hosts: { "forge.test": { upstream: upstream.origin, token: REAL_TOKEN } }
  });
  const base = proxy.url.replace("host.docker.internal", "127.0.0.1");
  await proxy.close();
  await assert.rejects(() => call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token }));
  upstream.server.close();
});

test("the container's gitconfig rewrites every form a remote can take", () => {
  const proxy = {
    url: "http://host.docker.internal:41234",
    token: "pi-git-test",
    hosts: [{ host: "git.example", sshPorts: ["2222"] }]
  };
  const config = gitProxyConfig(proxy);
  assert.match(config, /insteadOf = https:\/\/git\.example\//);
  assert.match(config, /insteadOf = git@git\.example:/);
  assert.match(config, /insteadOf = ssh:\/\/git@git\.example\//);
  assert.match(config, /insteadOf = ssh:\/\/git@git\.example:2222\//);
  assert.match(config, /url "http:\/\/host\.docker\.internal:41234\/git\.example\/"/);
  // The run token reaches git through a helper, never through a URL git echoes.
  assert.ok(!/insteadOf.*pi-git-test/.test(config));
  assert.match(config, /\[credential "http:\/\/host\.docker\.internal:41234"\]/);
  assert.match(config, /password=pi-git-test/);
  // The forge credential is the one thing that must not be in a file the
  // container can read.
  assert.ok(!config.includes(REAL_TOKEN));
});

test("a token command may answer bare, as KEY=value, or quoted", async () => {
  const upstream = await startUpstream();
  for (const [command, label] of [
    [`printf 'plain-token'`, "bare"],
    [`printf 'GITLAB_RO_TOKEN=plain-token\n'`, "kv"],
    [`printf 'GITLAB_RO_TOKEN="plain-token"\n'`, "dotenv"]
  ]) {
    const proxy = await startGitProxy({
      hosts: { "forge.test": { upstream: upstream.origin, user: "oauth2", tokenCommand: command } }
    });
    const base = proxy.url.replace("host.docker.internal", "127.0.0.1");
    await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    const decoded = Buffer.from(upstream.seen.at(-1).authorization.replace(/^Basic\s+/, ""), "base64").toString("utf8");
    assert.equal(decoded, "oauth2:plain-token", `${label} form`);
    await proxy.close();
  }
  upstream.server.close();
});

test("a token that itself contains = survives intact", async () => {
  const upstream = await startUpstream();
  const proxy = await startGitProxy({
    hosts: { "forge.test": { upstream: upstream.origin, user: "oauth2", tokenCommand: `printf 'glpat-abc=='` }
  } });
  const base = proxy.url.replace("host.docker.internal", "127.0.0.1");
  await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
  const decoded = Buffer.from(upstream.seen.at(-1).authorization.replace(/^Basic\s+/, ""), "base64").toString("utf8");
  assert.equal(decoded, "oauth2:glpat-abc==");
  await proxy.close();
  upstream.server.close();
});

test("a token is cleaned and control-character junk is refused", async () => {
  const upstream = await startUpstream();
  // A banner line before the value, a trailing newline, and a literal with a
  // stray newline — all reduce to the clean token, none reach a header raw.
  for (const [command, expected] of [
    [`printf 'Loaded from cache\nGL_TOKEN=realtok\n'`, "realtok"],
    [`printf 'realtok\r\n'`, "realtok"]
  ]) {
    const proxy = await startGitProxy({ hosts: { "forge.test": { upstream: upstream.origin, user: "oauth2", tokenCommand: command } } });
    const base = proxy.url.replace("host.docker.internal", "127.0.0.1");
    const response = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(response.status, 200);
    const decoded = Buffer.from(upstream.seen.at(-1).authorization.replace(/^Basic\s+/, ""), "base64").toString("utf8");
    assert.equal(decoded, `oauth2:${expected}`);
    await proxy.close();
  }

  // A token that is only a control character resolves to nothing: the host is
  // dropped with a warning instead of crashing the request.
  const warnings = [];
  const broken = await startGitProxy({
    hosts: { "forge.test": { upstream: upstream.origin, token: "\n\n" } },
    onWarning: (message) => warnings.push(message)
  });
  assert.equal(broken, null);
  assert.ok(warnings.some((w) => w.includes("resolved empty")));
  upstream.server.close();
});
test("a profile narrows the host table, and false opts out", () => {
  const config = { gitProxy: { "a.test": { token: "x" }, "b.test": { token: "y" } } };
  assert.deepEqual(Object.keys(resolveGitProxyHosts(config, {})), ["a.test", "b.test"]);
  assert.deepEqual(Object.keys(resolveGitProxyHosts(config, { gitProxy: ["b.test"] })), ["b.test"]);
  assert.equal(resolveGitProxyHosts(config, { gitProxy: false }), null);
  assert.equal(resolveGitProxyHosts({}, {}), null);
});

test("the proxy holding real forge tokens stays off the network", async () => {
  // A wider bind would expose a credential-holding listener to everything that
  // can route to this host; the container does not need it to reach the proxy.
  assert.equal(PROXY_BIND_ADDRESS, "127.0.0.1");

  const upstream = await startUpstream();
  const proxy = await startGitProxy({ hosts: { "forge.test": { upstream: upstream.origin, token: REAL_TOKEN } } });
  const bound = await new Promise((resolve) => {
    const probe = http.get(`http://127.0.0.1:${new URL(proxy.url).port}/`, (response) => {
      response.resume();
      resolve(response.socket.localAddress);
    });
    probe.on("error", () => resolve(null));
  });
  assert.equal(bound, "127.0.0.1");
  await proxy.close();
  upstream.server.close();
});

test("a profile asking for a proxy is not mistaken for a running one", () => {
  assert.equal(activeGitProxy({ gitProxy: true }), null);
  assert.equal(activeGitProxy({ gitProxy: ["a.test"] }), null);
  assert.ok(activeGitProxy({ gitProxy: { token: "t", url: "http://x", hosts: [] } }));
});

test("a run with a proxy mounts its own gitconfig instead of the host's", () => {
  const sandbox = {
    mode: "docker",
    image: "pi-sandbox-go:latest",
    mounts: ["~/.gitconfig:/home/pi/.gitconfig:ro"],
    env: [],
    gitProxy: { url: "http://host.docker.internal:41234", token: "pi-git-test", hosts: [{ host: "git.example", sshPorts: [] }] }
  };
  const args = buildDockerRunArgs({ sandbox, cwd: "/tmp", piArgs: [] });
  const mounts = args.filter((arg, index) => args[index - 1] === "-v");
  const gitconfigMounts = mounts.filter((mount) => mount.endsWith("/home/pi/.gitconfig:ro"));

  assert.equal(gitconfigMounts.length, 1);
  assert.ok(!gitconfigMounts[0].startsWith(`${process.env.HOME}/.gitconfig`));
  assert.ok(args.includes("host.docker.internal:host-gateway"));
});

test("a malformed request cannot crash the host process", async () => {
  // decodeURIComponent throws on a bad % escape, and the handler runs in the
  // companion, not the sandbox. Unguarded, one curl from inside the container
  // takes the host process down. The agent legitimately holds the run token, so
  // it reaches this path.
  await withProxy({}, async ({ base, proxy }) => {
    const raw = await new Promise((resolve, reject) => {
      const url = new URL(base);
      const request = http.request(
        {
          host: url.hostname,
          port: url.port,
          path: "/%zz/repo.git/info/refs?service=git-upload-pack",
          headers: { authorization: `Basic ${Buffer.from(`git:${proxy.token}`).toString("base64")}` }
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        }
      );
      request.on("error", reject);
      request.end();
    });
    assert.equal(raw, 400);
    // The proxy is still answering — the process did not die.
    const ok = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(ok.status, 200);
  });
});

test("a 304 is passed through, not mistaken for a redirect", async () => {
  const handler = (request, response) => {
    response.writeHead(304);
    response.end();
  };
  await withProxy({ handler }, async ({ base, proxy }) => {
    const response = await call(base, "/forge.test/repo.git/info/refs?service=git-upload-pack", { token: proxy.token });
    assert.equal(response.status, 304);
  });
});

test("percent-encoded traversal is refused, not forwarded", async () => {
  // fetch normalises a literal `..` away before sending, so an attacker sends
  // `%2e%2e`; the segments are decoded before the check, so it is caught.
  await withProxy({}, async ({ base, proxy, upstream }) => {
    const raw = await new Promise((resolve) => {
      const url = new URL(base);
      const request = http.request(
        {
          host: url.hostname,
          port: url.port,
          path: "/forge.test/%2e%2e/evil/info/refs?service=git-upload-pack",
          headers: { authorization: `Basic ${Buffer.from(`git:${proxy.token}`).toString("base64")}` }
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        }
      );
      request.end();
    });
    assert.equal(raw, 400);
    assert.equal(upstream.seen.length, 0);
  });
});

function rawGitRequest(base, reqPath, token, method = "GET") {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const request = http.request(
      {
        host: url.hostname,
        port: url.port,
        method,
        path: reqPath,
        headers: { authorization: authHeader(token) }
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({
          status: response.statusCode,
          body: Buffer.concat(chunks).toString("utf8")
        }));
      }
    );
    request.on("error", reject);
    request.end();
  });
}

test("strict percent-encoding, cyclic decoding, and raw service query reject bypasses (GITPROXY-01..05)", async () => {
  await withProxy({}, async ({ base, proxy, upstream }) => {
    const badRequests = [
      ["GET pct2f admin", "GET", "/forge.test/org%2fadmin/repo.git/info/refs?service=git-upload-pack"],
      ["GITPROXY-01 pct2f dotdot", "GET", "/forge.test/org%2f..%2fadmin/repo.git/info/refs?service=git-upload-pack"],
      ["uppercase pct2F", "GET", "/forge.test/org%2Fadmin/repo.git/info/refs?service=git-upload-pack"],
      ["nested pct2e2e", "GET", "/forge.test/org/%2e%2e/admin/repo.git/info/refs?service=git-upload-pack"],
      ["uppercase pct2E2E", "GET", "/forge.test/org/%2E%2E/admin/repo.git/info/refs?service=git-upload-pack"],
      ["GITPROXY-02 double encode", "GET", "/forge.test/org%252f..%252fadmin/repo.git/info/refs?service=git-upload-pack"],
      ["double encode without dotdot", "GET", "/forge.test/org%252fadmin/repo.git/info/refs?service=git-upload-pack"],
      ["triple encode POST", "POST", "/forge.test/org%25252fadmin/repo.git/git-upload-pack"],
      ["pct2f POST", "POST", "/forge.test/org%2fadmin/repo.git/git-upload-pack"],
      ["pct2f dotdot POST", "POST", "/forge.test/org%2f..%2fadmin/repo.git/git-upload-pack"],
      ["double encode dotdot POST", "POST", "/forge.test/org%252f..%252fadmin/repo.git/git-upload-pack"],
      ["pct2e2e POST", "POST", "/forge.test/%2e%2e/repo.git/git-upload-pack"],
      ["backslash segment", "GET", "/forge.test/org%5cadmin/repo.git/info/refs?service=git-upload-pack"],
      ["dot segment", "GET", "/forge.test/%2e/repo.git/info/refs?service=git-upload-pack"],
      ["GITPROXY-03 dup service diff", "GET", "/forge.test/org/repo.git/info/refs?service=git-upload-pack&service=git-receive-pack"],
      ["dup service same", "GET", "/forge.test/org/repo.git/info/refs?service=git-upload-pack&service=git-upload-pack"],
      ["dup service second empty", "GET", "/forge.test/org/repo.git/info/refs?service=git-upload-pack&service="],
      ["isolated bad percent %ZZ", "GET", "/forge.test/org%ZZ/repo.git/info/refs?service=git-upload-pack"],
      ["GITPROXY-04 bad percent and encoded key", "GET", "/forge.test/org%ZZ/repo.git/info/refs?service=git-upload-pack&%73ervice=git-receive-pack"],
      ["truncated percent %2", "GET", "/forge.test/org%2/repo.git/info/refs?service=git-upload-pack"],
      ["trailing bare %", "GET", "/forge.test/org/repo.git%"],
      ["encoded service alias", "GET", "/forge.test/org/repo.git/info/refs?service=git-upload-pack&%73ervice=git-receive-pack"],
      ["only encoded service key", "GET", "/forge.test/org/repo.git/info/refs?%73ervice=git-upload-pack"],
      ["encoded service after other param", "GET", "/forge.test/org/repo.git/info/refs?foo=1&%73ervice=git-upload-pack"],
      ["double-encoded service key", "GET", "/forge.test/org/repo.git/info/refs?%2573ervice=git-upload-pack"],
      ["uppercase SERVICE key", "GET", "/forge.test/org/repo.git/info/refs?SERVICE=git-upload-pack"],
      ["GITPROXY-05 empty service", "GET", "/forge.test/org/repo.git/info/refs?service="],
      ["whitespace service", "GET", "/forge.test/org/repo.git/info/refs?service=%20%20"],
      ["plus prefix service alias", "GET", "/forge.test/org/repo.git/info/refs?+service=git-receive-pack&service=git-upload-pack"],
      ["plus suffix service alias", "GET", "/forge.test/org/repo.git/info/refs?service=git-upload-pack&service+=git-receive-pack"],
      ["encoded plus service alias", "GET", "/forge.test/org/repo.git/info/refs?service=git-upload-pack&%2bservice=git-receive-pack"],
      ["semicolon query separator", "GET", "/forge.test/org/repo.git/info/refs?foo=1;service=git-receive-pack&service=git-upload-pack"],
      ["invalid utf8 in foreign query value", "GET", "/forge.test/org/repo.git/info/refs?service=git-upload-pack&x=%c0%af"],
      ["missing service", "GET", "/forge.test/org/repo.git/info/refs"]
    ];

    for (const [label, method, reqPath] of badRequests) {
      const res = await rawGitRequest(base, reqPath, proxy.token, method);
      assert.equal(res.status, 400, `${label} must return 400`);
      assert.ok(!res.body.includes(REAL_TOKEN), `${label} must not leak host token`);
    }

    // Push remains blocked with 403 when allowPush is false.
    const receiveRef = await rawGitRequest(
      base,
      "/forge.test/org/repo.git/info/refs?service=git-receive-pack",
      proxy.token,
      "GET"
    );
    assert.equal(receiveRef.status, 403);
    assert.ok(!receiveRef.body.includes(REAL_TOKEN));
    assert.equal(upstream.seen.length, 0, "no invalid or blocked request may reach upstream");

    // Valid fetch still succeeds.
    const valid = await rawGitRequest(
      base,
      "/forge.test/org/repo.git/info/refs?service=git-upload-pack",
      proxy.token,
      "GET"
    );
    assert.equal(valid.status, 200);
    assert.equal(upstream.seen.length, 1);
  });

  // Even when allowPush is true, duplicate service and %2f traversal must still be rejected with 400.
  await withProxy({ spec: { allowPush: true } }, async ({ base, proxy, upstream }) => {
    const dupPushRef = await rawGitRequest(
      base,
      "/forge.test/org/repo.git/info/refs?service=git-receive-pack&service=git-receive-pack",
      proxy.token,
      "GET"
    );
    assert.equal(dupPushRef.status, 400);

    const traversalPush = await rawGitRequest(
      base,
      "/forge.test/org%2fadmin/repo.git/git-receive-pack",
      proxy.token,
      "POST"
    );
    assert.equal(traversalPush.status, 400);
    assert.equal(upstream.seen.length, 0);
  });
});
