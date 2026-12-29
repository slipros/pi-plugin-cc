/**
 * Keep obvious secrets out of the journal.
 *
 * Storing prompts and answers means storing the contents of whatever repository
 * a run touched, and those contents sometimes include a key someone pasted into
 * a task ("here is the token, check why the API rejects it"). `redactArgs`
 * already does this for command lines; this is the same idea for free text.
 *
 * What it cannot do: recognise a secret with no recognisable shape. A random
 * 20-character password is indistinguishable from any other word, and this will
 * store it. Patterns catch the formats that announce themselves — provider
 * keys, bearer tokens, JWTs, `password=` assignments — and nothing else.
 */

const ANSI_ESCAPE_RX = new RegExp(
  [
    "\\x1b\\](?:[^\\x07\\x1b]|\\x1b(?!\\\\))*(?:\\x07|\\x1b\\\\)",
    "\\x1b[PX^_](?:[^\\x1b\\x07]|\\x1b(?!\\\\))*(?:\\x1b\\\\|\\x07)",
    "[\\x90\\x98\\x9d\\x9e\\x9f](?:[^\\x9c\\x07\\x1b]|\\x1b(?!\\\\))*(?:\\x9c|\\x07|\\x1b\\\\)",
    "\\x9b[0-?]*[ -/]*[@-~]",
    "\\x1b\\[[0-?]*[ -/]*[@-~]",
    "\\x1b[\\]PX^_][^\\x07\\x1b\\n]*",
    "[\\x90\\x98\\x9d\\x9e\\x9f][^\\x9c\\x07\\x1b\\n]*",
    "\\x1b[@-Z\\\\-_]",
    "[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f]"
  ].join("|"),
  "g"
);

/** Strip ANSI/OSC/DCS/C1 escape sequences and residual control bytes (except \\t, \\n, \\r). */
export function stripAnsi(text) {
  const value = String(text ?? "");
  if (!value) {
    return "";
  }
  return value.replace(ANSI_ESCAPE_RX, "");
}

const PATTERNS = [
  // Multiline PEM/PGP private key blocks (and truncated encrypted/indented headers with base64 body).
  [
    /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?-----END (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g,
    "<redacted private key>"
  ],
  [
    /[ \t]*-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----?(?:(?:[ \t]*\r?\n[ \t]*(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset):[^\r\n]*)*(?:[ \t]*\r?\n)+(?:[ \t]*(?!-----END )[A-Za-z0-9+/=]{16,}[ \t]*(?:\r?\n|$))*(?:[ \t]*(?!-----END )(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{1,15}[ \t]*(?:\r?\n|$))?)?/g,
    "<redacted private key>"
  ],
  // A URL with credentials in it (before token rules so prefixed secrets inside URLs stay intact).
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):(?!<redacted\b)([^\s@]+)@/gi, "$1:<redacted>@"],
  // A JWT: three base64url segments, the first of which decodes to a header.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "<redacted jwt>"],
  // `Authorization: Basic …` and `Bearer …` (case-insensitive), plus standalone `Basic …` / `Token …` credentials.
  [/\b(Authorization:\s*Basic\s+)(?!<redacted\b)[A-Za-z0-9._~+/=-]{8,}/gi, "$1<redacted>"],
  [/\b(bearer\s+)(?!<redacted\b)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1<redacted>"],
  [
    /\b([Bb][Aa][Ss][Ii][Cc]\s+)(?!<redacted\b)(?=[A-Za-z0-9._~+/=-]*(?:[0-9+/=-]|[A-Z][a-z]+[A-Z]|[a-z][A-Z]))[A-Za-z0-9._~+/-]{8,}=*/g,
    "$1<redacted>"
  ],
  [
    /\b([Tt][Oo][Kk][Ee][Nn]\s+)(?!<redacted\b)(?=[A-Za-z0-9._~+/-]*(?:[0-9._~+/-]|[A-Z][a-z]+[A-Z]|[a-z][A-Z]))[A-Za-z0-9._~+/-]{8,}=*/g,
    "$1<redacted>"
  ],
  // Provider keys and tokens that carry their own prefix. Use non-alphanumeric
  // lookbehind so `prefix_glpat-...` is still redacted while preserving words.
  [/(?<![A-Za-z0-9])(glpat-[A-Za-z0-9_-]{16,})/g, "<redacted token>"],
  [/(?<![A-Za-z0-9])(glsa_[A-Za-z0-9_-]{8,})/g, "<redacted token>"],
  [/(?<![A-Za-z0-9])(github_pat_[A-Za-z0-9_]{16,})/g, "<redacted token>"],
  [/(?<![A-Za-z0-9])(gh[pousr]_[A-Za-z0-9]{16,})/g, "<redacted token>"],
  [/(?<![A-Za-z0-9])(AIza[0-9A-Za-z_-]{20,})/g, "<redacted key>"],
  [
    /(?<![A-Za-z0-9])(pss_(?:[A-Za-z0-9_-]|:(?!(?:password|PASSWORD|passwd|PASSWD|api[_-]?key|API[_-]?KEY|secret|SECRET|private[_-]?key|PRIVATE[_-]?KEY|access[_-]?key|ACCESS[_-]?KEY|cookie|COOKIE|token|TOKEN)\s*[:=|])){16,})/g,
    "<redacted token>"
  ],
  [/(?<![A-Za-z0-9])(xox[baprs]-[A-Za-z0-9-]{10,})/g, "<redacted token>"],
  [/(?<![A-Za-z0-9])((?:AKIA|ASIA)[0-9A-Z]{16})\b/g, "<redacted key id>"],
  [/(?<![A-Za-z0-9])(sk[-_][A-Za-z0-9_-]{16,})/g, "<redacted key>"],
  [/(?<![A-Za-z0-9])(mk_[A-Za-z0-9_-]{16,})/g, "<redacted key>"],
  // Multi-pair `Cookie:` / `Set-Cookie:` headers (before single-value kv_secret).
  [/\b((?:set-)?cookie\s*:\s*)(?!<redacted\b)[^;\r\n|,="']+=[^;\r\n|,"']*(?:[ \t]*;[ \t]*[^;\s|,"'](?:[^;\r\n|,"']*[^;\s|,"'])?)+/gi, "$1<redacted>"],
  // An assignment that says what it holds: token=…, api_key: "my secret pass", password=… (length >= 6).
  [
    /\b([A-Za-z0-9_-]*(?:api[_-]?key|secret|private[_-]?key|password|passwd|access[_-]?key|cookie|token)["']?\s*[:=|]\s*)(?:(["'])(?!<redacted\b)(?=[ \t]*(?!\2)\S)(?:\\.|(?!\2)[^\\\r\n]){6,}\2|["']?(?!<redacted\b)(?!-{3,}(?:[\s|]|$))([^\s"',;}\]|]{6,})["']?)/gi,
    "$1<redacted>"
  ]
];

export function redactSecrets(text) {
  let out = stripAnsi(text);
  if (!out) {
    return "";
  }
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Cap a stored text field.
 *
 * A prompt can be a 200KB review diff and an answer can be just as long; the
 * journal is for finding and repeating runs, not for archiving their contents.
 * The tail is what gets dropped, and the cut says so — silently storing half a
 * prompt would make `rerun` quietly run something else.
 */
export function capText(text, limit) {
  const value = String(text ?? "");
  if (value.length <= limit) {
    return value;
  }
  const notice = `\n\n[... truncated for the journal, ${value.length - limit} more characters ...]`;
  return value.slice(0, limit) + notice;
}

/** What the journal stores for one text field: redacted, then bounded. */
export function forJournal(text, limit = 32 * 1024) {
  if (text === null || text === undefined) {
    return null;
  }
  return capText(redactSecrets(text), limit);
}
