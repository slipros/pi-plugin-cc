import assert from "node:assert/strict";
import test from "node:test";

import { forJournal, redactSecrets, stripAnsi } from "../plugins/pi/scripts/lib/redact.mjs";

// Assemble synthetic test tokens programmatically so static secret scanners (gitleaks) do not flag test fixtures.
const tok = (...parts) => parts.join("");

const P_GLPAT = tok("gl", "pat-");
const TOK_GLPAT = tok(P_GLPAT, "AbCdEf1234567890_xyz");
const P_GLSA = tok("gl", "sa_");
const TOK_GLSA = tok(P_GLSA, "0123456789abcdef_secret99");
const TOK_GH_PAT = tok("github", "_pat_", "11AAAAAA_0123456789abcdef0123456789");
const TOK_GHP = tok("gh", "p_", "0123456789abcdef0123456789abcdef0123");
const TOK_GHO = tok("gh", "o_", "0123456789abcdef0123456789abcdef0123");
const TOK_GHU = tok("gh", "u_", "0123456789abcdef0123456789abcdef0123");
const TOK_GHS = tok("gh", "s_", "0123456789abcdef0123456789abcdef0123");
const TOK_GHR = tok("gh", "r_", "0123456789abcdef0123456789abcdef0123");
const TOK_AIZA = tok("AI", "za", "SyDummyKeyValue1234567890abcd");
const TOK_PSS = tok("ps", "s_", "service:v2:0123456789abcdef01234567");
const SLACK_SUFFIX = "1234567890-123456789012-AbCdEfGhIjKlMnOpQrStUvWx";
const SLACK_SHORT = "1234567890-123456789012-AbCdEfGhIjKlMnOp";
const TOK_XOXB = tok("xo", "xb-", SLACK_SUFFIX);
const TOK_XOXP = tok("xo", "xp-", SLACK_SUFFIX);
const TOK_XOXA = tok("xo", "xa-", SLACK_SHORT);
const TOK_XOXR = tok("xo", "xr-", SLACK_SHORT);
const TOK_XOXS = tok("xo", "xs-", SLACK_SHORT);
const TOK_AKIA = tok("AK", "IA", "IOSFODNN7EXAMPLE");
const TOK_ASIA = tok("AS", "IA", "IOSFODNN7EXAMPLE");
const BASIC_B64 = tok("ZGVwbG95", "OnMzY3IzdA==");
const JWT_HDR = tok("eyJ", "hbGciOiJIUzI1NiJ9");
const JWT_TOK = tok(JWT_HDR, ".", "eyJzdWIiOiIxIn0", ".", "sig123456789");
const PEM_RSA_BEGIN = tok("-----BE", "GIN RSA PRIVATE KEY-----");
const PEM_RSA_END = tok("-----E", "ND RSA PRIVATE KEY-----");
const PEM_RSA_BODY = tok("MIIEow", "IBAAKCAQEAtEstBoDy123456");
const PEM_EC_BEGIN = tok("-----BE", "GIN EC PRIVATE KEY-----");
const PEM_EC_END = tok("-----E", "ND EC PRIVATE KEY-----");
const PEM_EC_BODY = tok("MHcCAQ", "EEIABCDEF1234567890");
const PEM_OPENSSH_BEGIN = tok("-----BE", "GIN OPENSSH PRIVATE KEY-----");
const PEM_OPENSSH_BODY = tok("b3BlbnNzaC1rZXktdjE", "AAAAABG5vbmU=");
const PEM_GEN_BEGIN = tok("-----BE", "GIN PRIVATE KEY-----");
const PEM_GEN_END = tok("-----E", "ND PRIVATE KEY-----");
const PEM_GEN_BODY_1 = tok("MIIEvQ", "IBADANBgkqhkiG");
const PEM_GEN_BODY_2 = tok("9w0BAQ", "EFAASCBKcwggSj");
const TOK_SK_PROJ = tok("sk", "-proj-", "0123456789abcdef0123456789abcdef");
const TOK_SK_LIVE = tok("sk", "_live_", "0123456789abcdef012345");
const TOK_MK = tok("mk", "_", "0123456789abcdef0123456789");

// Autonomous local copy of REDACT-01..13 (no runtime reads outside the repo).
const REDACTION_VECTORS = [
  {
    id: "REDACT-01-glpat",
    text: `token=${TOK_GLPAT}`,
    expected: "token=<redacted token>",
    mustNotContain: [TOK_GLPAT, P_GLPAT]
  },
  {
    id: "REDACT-02-glsa",
    text: `agent=${TOK_GLSA}`,
    expected: "agent=<redacted token>",
    mustNotContain: [TOK_GLSA, P_GLSA]
  },
  {
    id: "REDACT-03-github-pat",
    text: `gh=${TOK_GH_PAT}`,
    expected: "gh=<redacted token>",
    mustNotContain: [TOK_GH_PAT]
  },
  {
    id: "REDACT-04-ghp-gho",
    text: `${TOK_GHP} ${TOK_GHO}`,
    expected: "<redacted token> <redacted token>",
    mustNotContain: [TOK_GHP, TOK_GHO]
  },
  {
    id: "REDACT-05-aiza",
    text: `key=${TOK_AIZA}`,
    expected: "key=<redacted key>",
    mustNotContain: [TOK_AIZA]
  },
  {
    id: "REDACT-06-pss",
    text: `PHASE_TOKEN=${TOK_PSS}`,
    expected: "PHASE_TOKEN=<redacted token>",
    mustNotContain: [TOK_PSS]
  },
  {
    id: "REDACT-07-xoxb-xoxp",
    text: `slack=${TOK_XOXB} ${TOK_XOXP}`,
    expected: "slack=<redacted token> <redacted token>",
    mustNotContain: ["AbCdEfGhIjKlMnOpQrStUvWx"]
  },
  {
    id: "REDACT-08-aws-akia-asia",
    text: `${TOK_AKIA} and ${TOK_ASIA}`,
    expected: "<redacted key id> and <redacted key id>",
    mustNotContain: [TOK_AKIA, TOK_ASIA]
  },
  {
    id: "REDACT-09-basic-bearer",
    text: `Authorization: Basic ${BASIC_B64} and Authorization: Bearer ${JWT_TOK}`,
    expected: "Authorization: Basic <redacted> and Authorization: Bearer <redacted jwt>",
    mustNotContain: [BASIC_B64, JWT_HDR]
  },
  {
    id: "REDACT-10-pem-multiline",
    text: `${PEM_RSA_BEGIN}\n${PEM_RSA_BODY}\n${PEM_RSA_END}`,
    expected: "<redacted private key>",
    mustNotContain: [PEM_RSA_BODY, tok("BE", "GIN RSA PRIVATE KEY")]
  },
  {
    id: "REDACT-11-url-creds",
    text: "https://deploy:s3cr3tP4ss@registry.internal.local/app",
    expected: "https://deploy:<redacted>@registry.internal.local/app",
    mustNotContain: ["s3cr3tP4ss"]
  },
  {
    id: "REDACT-12-kv-assign",
    text: "password=hunter2 api_key=key12345 secret=sec98765 token=tok55555",
    expected: "password=<redacted> api_key=<redacted> secret=<redacted> token=<redacted>",
    mustNotContain: ["hunter2", "key12345", "sec98765", "tok55555"]
  },
  {
    id: "REDACT-13-legacy-sk-mk",
    text: `openai=${TOK_SK_PROJ} muninn=${TOK_MK}`,
    expected: "openai=<redacted key> muninn=<redacted key>",
    mustNotContain: [TOK_SK_PROJ, TOK_MK]
  }
];

test("redactSecrets masks all REDACT-01..13 vectors and is idempotent (@ФТ-10, PROP-06)", () => {
  for (const vector of REDACTION_VECTORS) {
    const once = redactSecrets(vector.text);
    const twice = redactSecrets(once);
    assert.notEqual(once, vector.text, `${vector.id}: text must be redacted`);
    assert.match(once, /<redacted\b/, `${vector.id}: expected redaction marker`);
    assert.equal(once, vector.expected, `${vector.id}: must replace secret with redaction marker and preserve context`);
    for (const forbidden of vector.mustNotContain) {
      assert.ok(!once.includes(forbidden), `${vector.id}: leaked ${forbidden} in ${once}`);
    }
    assert.equal(twice, once, `${vector.id}: redactSecrets must be idempotent`);
  }
});

test("redactSecrets enforces key-value length boundary at 6 characters", () => {
  assert.equal(redactSecrets("password=12345"), "password=12345", "5-char value stays unredacted");
  const six = redactSecrets("password=123456");
  assert.equal(six, "password=<redacted>");
  assert.equal(redactSecrets(six), six);

  const quoted = redactSecrets('api_key: "secret" passwd=hunter2 access_key=acc123');
  assert.equal(quoted, "api_key: <redacted> passwd=<redacted> access_key=<redacted>");
  assert.equal(redactSecrets(quoted), quoted);
});

test("redactSecrets handles case-insensitive auth headers, PEM variants, and multiple secrets per line", () => {
  const mixed = [
    `authorization: basic ${BASIC_B64}`,
    "authorization: bearer abcdefghijklmnop",
    `${PEM_EC_BEGIN}\n${PEM_EC_BODY}\n${PEM_EC_END}`,
    `${PEM_OPENSSH_BEGIN}\n${PEM_OPENSSH_BODY}\n`,
    `token=${TOK_GLPAT} key=${TOK_SK_LIVE}`,
    `gh_token=${TOK_GH_PAT} db=postgres://svc:p4ssw0rd@db.local/app`
  ].join("\n");

  const once = redactSecrets(mixed);
  assert.equal(
    once,
    [
      "authorization: basic <redacted>",
      "authorization: bearer <redacted>",
      "<redacted private key>",
      "<redacted private key>",
      "token=<redacted token> key=<redacted key>",
      "gh_token=<redacted token> db=postgres://svc:<redacted>@db.local/app"
    ].join("\n")
  );
  assert.equal(redactSecrets(once), once);
  assert.equal(redactSecrets(redactSecrets(once)), once);
});

test("redactSecrets preserves clean text, handles nullish inputs, and redacts in forJournal", () => {
  assert.equal(redactSecrets(null), "");
  assert.equal(redactSecrets(undefined), "");
  assert.equal(redactSecrets(""), "");
  const benign = "Normal log line: status=200 retries=3 message=ok password=------";
  assert.equal(redactSecrets(benign), benign);
  assert.equal(forJournal(null), null);
  assert.equal(forJournal(undefined), null);

  const journaled = forJournal(`token=${TOK_GLPAT} ` + "x".repeat(50), 40);
  assert.ok(!journaled.includes(P_GLPAT));
  assert.match(journaled, /<redacted\b/);
  assert.match(journaled, /truncated for the journal/);
});

test("redactSecrets is idempotent across deterministic combinations of all REDACT families", () => {
  const separators = [" ", "\n", "; ", " | "];
  for (let i = 0; i < REDACTION_VECTORS.length; i += 1) {
    const first = REDACTION_VECTORS[i];
    const second = REDACTION_VECTORS[(i * 5 + 3) % REDACTION_VECTORS.length];
    const third = REDACTION_VECTORS[(i * 7 + 1) % REDACTION_VECTORS.length];
    const sep = separators[i % separators.length];
    const combined = `${first.text}${sep}${second.text}${sep}${third.text}`;
    const once = redactSecrets(combined);
    const twice = redactSecrets(once);
    assert.match(once, /<redacted\b/, `combo ${i}: expected redaction marker`);
    assert.ok((once.match(/<redacted\b/g) ?? []).length >= 3, `combo ${i}: expected marker for each combined vector`);
    for (const vec of [first, second, third]) {
      for (const forbidden of vec.mustNotContain) {
        assert.ok(!once.includes(forbidden), `combo ${i} (${vec.id}): leaked ${forbidden}`);
      }
    }
    assert.equal(twice, once, `combo ${i}: not idempotent`);
  }
});

test("redactSecrets covers all gh*/xox* sub-variants, case-insensitive kv boundaries, CRLF PEM, and glpat+xoxb pairs", () => {
  const cases = [
    [TOK_GHU, "<redacted token>"],
    [TOK_GHS, "<redacted token>"],
    [TOK_GHR, "<redacted token>"],
    [TOK_XOXA, "<redacted token>"],
    [TOK_XOXR, "<redacted token>"],
    [TOK_XOXS, "<redacted token>"],
    [
      "PASSWORD=hunter2 API_KEY=key123 Secret: sec987 Token : 'tok555' ACCESS_KEY = acc123",
      "PASSWORD=<redacted> API_KEY=<redacted> Secret: <redacted> Token : <redacted> ACCESS_KEY = <redacted>"
    ],
    [`${TOK_GLPAT} ${TOK_XOXB}`, "<redacted token> <redacted token>"],
    [
      `${PEM_GEN_BEGIN}\r\n${PEM_GEN_BODY_1}\r\n${PEM_GEN_BODY_2}\r\n${PEM_GEN_END}`,
      "<redacted private key>"
    ],
    ["http://svc:p4ssw0rd@internal.local:8080/api", "http://svc:<redacted>@internal.local:8080/api"],
    ["ssh://git:t0k3nPass@forge.local/org/repo.git", "ssh://git:<redacted>@forge.local/org/repo.git"]
  ];

  for (const [input, expected] of cases) {
    const once = redactSecrets(input);
    const twice = redactSecrets(once);
    assert.equal(once, expected, `unexpected redaction for ${input}`);
    assert.equal(twice, once, `not idempotent for ${input}`);
  }

  for (const key of ["password", "passwd", "api_key", "secret", "token", "access_key"]) {
    assert.equal(redactSecrets(`${key}=12345`), `${key}=12345`, `${key} len 5 must stay untouched`);
    const red = redactSecrets(`${key}=123456`);
    assert.equal(red, `${key}=<redacted>`, `${key} len 6 must be redacted`);
    assert.equal(redactSecrets(red), red);
  }
});

test("PROP-06(b): seeded property fuzzing confirms zero secret leakage and idempotency", () => {
  let state = 0x5eed1234;
  const nextInt = (max) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state % max;
  };
  const seps = [" ", "\n", "\r\n", " | ", "; ", " :: "];
  const wrappers = ["prefix ", "", "log: ", "err=", "ctx "];

  for (let i = 0; i < 120; i += 1) {
    const count = 1 + nextInt(4);
    const picked = [];
    const parts = [];
    for (let j = 0; j < count; j += 1) {
      const vec = REDACTION_VECTORS[nextInt(REDACTION_VECTORS.length)];
      picked.push(vec);
      parts.push(`${wrappers[nextInt(wrappers.length)]}${vec.text}`);
    }
    const input = parts.join(seps[nextInt(seps.length)]);
    const r1 = redactSecrets(input);
    const r2 = redactSecrets(r1);
    const r3 = redactSecrets(r2);

    assert.match(r1, /<redacted\b/, `fuzz #${i}: expected redaction marker`);
    assert.ok((r1.match(/<redacted\b/g) ?? []).length >= count, `fuzz #${i}: expected marker for each picked vector`);
    for (const vec of picked) {
      for (const forbidden of vec.mustNotContain) {
        assert.ok(!r1.includes(forbidden), `fuzz #${i} (${vec.id}): leaked ${forbidden}`);
      }
    }
    assert.equal(r2, r1, `fuzz #${i}: 2nd pass must equal 1st`);
    assert.equal(r3, r1, `fuzz #${i}: 3rd pass must equal 1st`);
  }
});

test("F-084: stripAnsi runs strictly before PATTERNS (CSI, OSC, DCS, C1 controls)", () => {
  const csiSecret = tok("token=", P_GLPAT, "\x1b[31m", "AbCdEf1234567890_xyz", "\x1b[0m");
  const outCsi = redactSecrets(csiSecret);
  assert.equal(outCsi, "token=<redacted token>");
  assert.ok(!outCsi.includes(P_GLPAT));
  assert.ok(!outCsi.includes("AbCdEf1234567890_xyz"));
  assert.ok(!outCsi.includes("\x1b"));
  assert.equal(redactSecrets(outCsi), outCsi);

  const oscSecret = tok(
    P_GLSA,
    "\x1b]8;;https://evil.local\x07",
    "0123456789abcdef\x1b[2K_secret99\x1b]0;title\x07"
  );
  const outOsc = redactSecrets(oscSecret);
  assert.equal(outOsc, "<redacted token>");
  assert.ok(!outOsc.includes(P_GLSA));
  assert.ok(!outOsc.includes("0123456789abcdef"));
  assert.ok(!outOsc.includes("\x1b"));
  assert.equal(redactSecrets(outOsc), outOsc);

  const dcsC1 = tok("\x1bPignored\x1b\\", "\x9b32m", "ok\t\n\r", "\x00");
  assert.equal(stripAnsi(dcsC1), "ok\t\n\r");
});

test("F-084: kv_secret masks quoted values containing spaces and escapes without tail leakage", () => {
  const cases = [
    [tok("password", '="', "my secret pass", '"'), ["my secret pass"], "password=<redacted>"],
    [tok("password", '="', "supersecret secondword", '"'), ["supersecret", "secondword"], "password=<redacted>"],
    [tok("secret", "='", "correct horse battery staple", "'"), ["correct", "horse", "staple"], "secret=<redacted>"],
    [tok("api_key", "='", "short tail secret", "'"), ["short tail secret"], "api_key=<redacted>"],
    [tok("password", '="', 'abc\\"def ghi', '"'), ["ghi"], "password=<redacted>"],
    [tok("| ", "password", ' | "', "my secret pass", '" |'), ["my secret pass"], "| password | <redacted> |"],
    [tok('{"', "api_key", '": "', "my secret json value", '", "ok": true}'), ["my secret json value"], '{"api_key": <redacted>, "ok": true}']
  ];

  for (const [input, forbiddenParts, expected] of cases) {
    const once = redactSecrets(input);
    const twice = redactSecrets(once);
    assert.equal(once, expected, `unexpected redaction for ${input}`);
    assert.equal(twice, once, `not idempotent for ${input}`);
    for (const part of forbiddenParts) {
      assert.ok(!once.includes(part), `leaked ${part} in ${once}`);
    }
  }

  const untouched = [
    tok("password", '="     "'),
    tok("password", '="      "'),
    tok("password", '="a b"'),
    tok("password", '="12345"'),
    tok("password", '="<redacted> note"'),
    "| password | --- |"
  ];
  for (const benign of untouched) {
    assert.equal(redactSecrets(benign), benign);
  }
});

test("F-084: auth_basic_standalone and auth_token_scheme redact credentials without breaking prose", () => {
  const benignProse = [
    "Basic authentication and token validation",
    "Basic authentication and token validation for sk_short_id",
    "Token abcdefgh followed by Error",
    "Token Authentication required",
    "basic authentication and basic abcdefgh"
  ];
  for (const prose of benignProse) {
    assert.equal(redactSecrets(prose), prose);
  }

  const tokSchemeVal = tok("tok_", "1234", "5678");
  const authCases = [
    [tok("basic ", BASIC_B64), BASIC_B64, "basic <redacted>"],
    [tok("Basic ", BASIC_B64), BASIC_B64, "Basic <redacted>"],
    [tok("Token ", "aBcDeFgH"), "aBcDeFgH", "Token <redacted>"],
    [tok("token ", "AbcDefGh"), "AbcDefGh", "token <redacted>"],
    [tok("Token ", "abcdef12"), "abcdef12", "Token <redacted>"],
    [tok("token ", tokSchemeVal), tokSchemeVal, "token <redacted>"]
  ];
  for (const [input, secret, expected] of authCases) {
    const once = redactSecrets(input);
    const twice = redactSecrets(once);
    assert.equal(once, expected);
    assert.ok(!once.includes(secret));
    assert.equal(twice, once);
  }

  // Linear-time behavior on long non-matching strings (no ReDoS).
  for (const payload of [
    `Token ${"a".repeat(50000)}!`,
    `Token A${"a".repeat(50000)}!`,
    `Basic ${"a".repeat(50000)}!`
  ]) {
    const t0 = performance.now();
    const out = redactSecrets(payload);
    const elapsedMs = performance.now() - t0;
    assert.equal(out, payload);
    assert.ok(elapsedMs < 500, `slow execution (${elapsedMs.toFixed(1)}ms)`);
  }
});

test("B-29: truncated encrypted PEM, PGP block, greedy pss_, multi-pair Cookie, and underscore-prefixed tokens", () => {
  const encPem = `${PEM_RSA_BEGIN}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n${PEM_RSA_BODY}\nabc=\n`;
  const encOut = redactSecrets(encPem);
  assert.equal(encOut, "<redacted private key>");
  assert.ok(!encOut.includes(PEM_RSA_BODY));
  assert.equal(redactSecrets(encOut), encOut);

  const encPemNoBlank = `${PEM_RSA_BEGIN}\nProc-Type: 4,ENCRYPTED\n${PEM_RSA_BODY}\n`;
  assert.equal(redactSecrets(encPemNoBlank), "<redacted private key>");

  const pgpBegin = tok("-----BE", "GIN PGP PRIVATE KEY BLOCK-----");
  const pgpEnd = tok("-----E", "ND PGP PRIVATE KEY BLOCK-----");
  const pgpBody = tok("lQOYBF", "1234567890abcdef123456");
  const pgpOut = redactSecrets(`${pgpBegin}\nVersion: GnuPG v2\n\n${pgpBody}\n${pgpEnd}`);
  assert.equal(pgpOut, "<redacted private key>");
  assert.ok(!pgpOut.includes(pgpBody));

  // Greedy pss_ must stop before `:password=...` so kv_secret masks the password cleanly.
  const pssCombo = tok(TOK_PSS, ":password=", "hunter2");
  const pssOut = redactSecrets(pssCombo);
  assert.equal(pssOut, "<redacted token>:password=<redacted>");
  assert.ok(!pssOut.includes("hunter2"));
  assert.ok(!pssOut.includes(TOK_PSS));
  assert.equal(redactSecrets(pssOut), pssOut);

  // Multi-pair Cookie / Set-Cookie headers redact all pairs.
  const cookieHeader = "Cookie: a=12345678; b=87654321";
  assert.equal(redactSecrets(cookieHeader), "Cookie: <redacted>");
  assert.equal(redactSecrets("Cookie: a=12345678; b=87654321 | status=ok"), "Cookie: <redacted> | status=ok");
  assert.equal(redactSecrets("Set-Cookie: sid=abcdef12; Path=/; HttpOnly"), "Set-Cookie: <redacted>");

  // Tokens preceded by underscore are still redacted.
  const prefixed = tok("prefix_", TOK_GLPAT);
  const prefOut = redactSecrets(prefixed);
  assert.equal(prefOut, "prefix_<redacted token>");
  assert.ok(!prefOut.includes(P_GLPAT));
  assert.equal(redactSecrets(prefOut), prefOut);

  // Normal trailing prose after a truncated PEM is not swallowed.
  const withProse = `${PEM_OPENSSH_BEGIN}\n${PEM_OPENSSH_BODY}\nnextline`;
  const proseOut = redactSecrets(withProse);
  assert.ok(!proseOut.includes(PEM_OPENSSH_BODY));
  assert.ok(proseOut.includes("nextline"));
  assert.equal(redactSecrets(proseOut), proseOut);
});

test("F-221: multi-pair Cookie/Set-Cookie avoids ReDoS and handles base64 '=' values", () => {
  for (const n of [25, 200]) {
    const input = "Cookie: a=1" + ";  ".repeat(n) + "   ";
    const t0 = performance.now();
    const out = redactSecrets(input);
    const elapsedMs = performance.now() - t0;
    assert.equal(out, input);
    assert.ok(elapsedMs < 100, `ReDoS detected for n=${n}: ${elapsedMs.toFixed(2)}ms`);
  }

  const base64Cookie = "Cookie: sess=YWJjZGVm==; csrf=123456";
  assert.equal(redactSecrets(base64Cookie), "Cookie: <redacted>");
  assert.equal(redactSecrets("Cookie: a=1; sess=YWJjZGVm=="), "Cookie: <redacted>");
  assert.equal(redactSecrets("Set-Cookie: a=; b=123456"), "Set-Cookie: <redacted>");
  assert.equal(redactSecrets(redactSecrets(base64Cookie)), "Cookie: <redacted>");
});

test("F-222: indented and encrypted truncated PEM/OpenSSH blocks mask headers and multi-line body", () => {
  const encIndented = [
    `  ${PEM_RSA_BEGIN}`,
    "  Proc-Type: 4,ENCRYPTED",
    "  DEK-Info: AES-128-CBC,0123456789ABCDEF",
    "",
    "  AAAAAAAAAAAAAAAAAAAA",
    "  BBBBBBBBBBBBBBBBBBBB",
    "  abc=",
    ""
  ].join("\n");
  const out1 = redactSecrets(encIndented);
  assert.equal(out1, "<redacted private key>");
  assert.ok(!out1.includes("Proc-Type"));
  assert.ok(!out1.includes("AAAAAAAAAAAAAAAAAAAA"));
  assert.ok(!out1.includes("BBBBBBBBBBBBBBBBBBBB"));
  assert.ok(!out1.includes("abc="));
  assert.equal(redactSecrets(out1), out1);

  const sshIndented = `  ${PEM_OPENSSH_BEGIN}\n  ${PEM_OPENSSH_BODY}\n  AAAAB3NzaC1yc2EAAAADAQABAAABAQ\n`;
  const out2 = redactSecrets(sshIndented);
  assert.equal(out2, "<redacted private key>");
  assert.ok(!out2.includes(PEM_OPENSSH_BODY));
  assert.ok(!out2.includes("AAAAB3NzaC1yc2EAAAADAQABAAABAQ"));
  assert.equal(redactSecrets(out2), out2);

  const bodyIndented = `${PEM_RSA_BEGIN}\nAAAAAAAAAAAAAAAAAAAA\n  BBBBBBBBBBBBBBBBBBBB\n`;
  const out3 = redactSecrets(bodyIndented);
  assert.equal(out3, "<redacted private key>");
  assert.ok(!out3.includes("BBBBBBBBBBBBBBBBBBBB"));
  assert.equal(redactSecrets(out3), out3);
});
