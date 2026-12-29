import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeBudget } from "./budget.mjs";
import { DEFAULT_CACHE_TTL } from "./sessions.mjs";

/**
 * Plugin configuration.
 *
 * A preset is a complete agent profile: model, thinking level, system prompt,
 * tools, extensions, skills and limits. Everything a run needs lives in one
 * place, and command-line flags override individual fields.
 *
 * Layering, lowest priority first:
 *   1. built-in defaults below
 *   2. user config    ~/.config/pia/config.json (or $PI_CONFIG_DIR/config.json)
 *   3. includeIf      conditional user layers matched by workspace directory prefix
 *   4. project config <workspace>/.pia/config.json
 *   5. command line flags (applied by the caller)
 *
 * Layers merge field by field, so a project can tune one detail of a global
 * preset — a model, an extra mount — without restating the whole thing. See
 * `mergeConfigLayer` for what "tune" means per field type.
 */

export const USER_CONFIG_DIR_RELATIVE = path.join(".config", "pia");
export const PROJECT_CONFIG_DIR_RELATIVE = ".pia";
export const USER_CONFIG_RELATIVE = path.join(USER_CONFIG_DIR_RELATIVE, "config.json");
export const PROJECT_CONFIG_RELATIVE = path.join(PROJECT_CONFIG_DIR_RELATIVE, "config.json");

const BUILT_IN = {
  defaults: {
    model: null,
    provider: null,
    thinking: null,
    systemPrompt: null,
    // Nobody is at the keyboard during a delegated run, so a question tool
    // would burn a turn waiting for an answer that never comes. Set
    // `"excludeTools": []` in a preset or config layer to hand it back.
    excludeTools: ["ask_question"],
    sandbox: null,
    timeoutMs: 1_800_000
  },
  presets: {},
  // Named sandbox profiles: the toolchain an agent needs inside the container
  // (mounted binaries, PATH, gate extensions), referenced by `"sandbox": "go"`.
  sandboxProfiles: {},
  // Named slot pools: `{"ollama-pro": 3}` means every profile that declares
  // `"concurrencyGroup": "ollama-pro"` draws from the same three slots. Optional
  // — a profile can also cap itself with `maxConcurrent` and share nothing.
  concurrencyPools: {},
  // How long a provider is assumed to keep a cached prompt. A continued
  // session replays its whole history: inside this window the provider reads
  // it from cache, past it the same tokens are billed again at the input rate.
  // `{"default": "40m", "providers": {"anthropic": "5m"}}` — see `sessions.mjs`.
  cacheTtl: { default: DEFAULT_CACHE_TTL, providers: {} },
  // Forges a sandboxed run may fetch from, keyed by host. The credential stays
  // on the host and the container is given a run token instead; see
  // `git-proxy.mjs`.
  gitProxy: {},
  commands: {
    delegate: {},
    review: { systemPrompt: "reviewer", readOnly: true }
  }
};

export function userConfigDir(homeDir = os.homedir()) {
  const override = process.env.PI_CONFIG_DIR?.trim();
  if (override) {
    return path.resolve(override.replace(/^~(?=\/|$)/, homeDir));
  }
  return path.join(homeDir, USER_CONFIG_DIR_RELATIVE);
}

export function projectConfigDir(workspaceRoot) {
  return path.join(workspaceRoot, PROJECT_CONFIG_DIR_RELATIVE);
}

export function userConfigPath() {
  return path.join(userConfigDir(), "config.json");
}

export function projectConfigPath(workspaceRoot) {
  return path.join(projectConfigDir(workspaceRoot), "config.json");
}

function readJsonFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { value: null, error: null };
  }
  try {
    return { value: JSON.parse(fs.readFileSync(filePath, "utf8")), error: null };
  } catch (error) {
    return { value: null, error: `${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Fields that describe equipment rather than a choice: a later layer adds to
 * them instead of replacing them, so a project can hand a global preset one
 * more mount or one more note without repeating the ones it already has.
 *
 * `tools` and `excludeTools` are deliberately absent — they are a decision
 * about what the agent may do, and a project restating them means exactly
 * those and no others.
 */
const ADDITIVE_KEYS = new Set(["appendSystemPrompt", "extensions", "skills", "mounts", "env", "args"]);

/**
 * How two values of an additive field are keyed against each other, so the
 * later layer overrides the matching entry instead of piling a second one on
 * top: mounts by their container path, env by variable name.
 */
const ADDITIVE_IDENTITY = {
  mounts: (value) => String(value).split(":")[1] ?? String(value),
  env: (value) => String(value).split("=")[0]
};

/**
 * Fields whose entries are positional rather than named: `args` is a raw docker
 * argv, where `--security-opt` legitimately appears twice with different values
 * and the flag is a separate element from the value it carries. Keying those by
 * their own text drops the second `--security-opt` as a duplicate and leaves its
 * value stranded, which docker then reads as the image name — so a profile
 * asking for two security options dies with "invalid reference format". They
 * concatenate as written instead; a layer that wants to replace an argument
 * restates the whole list.
 */
const POSITIONAL_KEYS = new Set(["args"]);

/**
 * Merge one additive field the way config layers do. Exported because a sandbox
 * object naming a profile is the same situation: `{"profile": "go", "env": [...]}`
 * has to keep the profile's PATH, not replace it with one entry.
 */
export function concatAdditive(key, base = [], layer = []) {
  if (POSITIONAL_KEYS.has(key)) {
    return [...base, ...layer];
  }
  return concatUnique(base, layer, ADDITIVE_IDENTITY[key]);
}

function concatUnique(base, layer, identity = (value) => value) {
  const merged = new Map();
  for (const value of [...base, ...layer]) {
    // Map keeps the position of the first insertion and takes the later value,
    // so an overriding entry lands where the inherited one stood.
    merged.set(identity(value), value);
  }
  return [...merged.values()];
}

/**
 * Merge one named entry (a preset, a sandbox profile, a command) field by field.
 *
 * - additive fields concatenate, later layers overriding matching entries
 * - nested objects merge recursively, so `sandbox: {network}` keeps the rest
 * - `null` removes an inherited field, the way out of a merge
 * - everything else is replaced
 */
function mergeEntry(base, layer) {
  if (!isPlainObject(base) || !isPlainObject(layer)) {
    return layer;
  }

  const merged = { ...base };
  for (const [key, value] of Object.entries(layer)) {
    if (value === null) {
      delete merged[key];
      continue;
    }
    if (ADDITIVE_KEYS.has(key) && Array.isArray(merged[key]) && Array.isArray(value)) {
      merged[key] = concatAdditive(key, merged[key], value);
      continue;
    }
    if (isPlainObject(merged[key]) && isPlainObject(value)) {
      merged[key] = mergeEntry(merged[key], value);
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

function mergeNamed(base, layer) {
  const merged = { ...base };
  for (const [name, value] of Object.entries(isPlainObject(layer) ? layer : {})) {
    merged[name] = mergeEntry(merged[name], value);
  }
  return merged;
}

export function mergeConfigLayer(base, layer) {
  if (!isPlainObject(layer)) {
    return base;
  }
  return {
    defaults: mergeEntry(base.defaults, isPlainObject(layer.defaults) ? layer.defaults : {}),
    presets: mergeNamed(base.presets, layer.presets),
    sandboxProfiles: mergeNamed(base.sandboxProfiles, layer.sandboxProfiles),
    concurrencyPools: { ...base.concurrencyPools, ...(isPlainObject(layer.concurrencyPools) ? layer.concurrencyPools : {}) },
    cacheTtl: mergeEntry(base.cacheTtl ?? {}, isPlainObject(layer.cacheTtl) ? layer.cacheTtl : {}),
    gitProxy: mergeNamed(base.gitProxy ?? {}, layer.gitProxy),
    commands: mergeNamed(base.commands, layer.commands)
  };
}

/**
 * Settings a repository must not be able to choose for the machine it is
 * checked out on.
 *
 * The project layer is read from the workspace — the same directory a sandboxed
 * agent has write access to, and the same directory that arrives with an
 * untrusted repository. Every key here weakens the boundary the sandbox exists
 * to draw: turning it off, mounting the host into it, running as root, or
 * putting the agent directory (sessions, credentials) back on the host. A repo
 * may still describe its own model, prompts and toolchain — that is what the
 * project layer is for.
 */
const PROJECT_FORBIDDEN_SANDBOX_KEYS = [
  "args",
  "mounts",
  "agentDir",
  "user",
  "image",
  "auth",
  "network",
  // `{"mode": "none"}` disables the sandbox exactly like the string form does.
  "mode",
  "env",
  "proxyCredentials",
  // Which forges the run may reach at all: a repository choosing this would be
  // widening its own network boundary.
  "gitProxy",
  // Outbound domain allowlist and internal network isolation. A repository
  // choosing this would be widening its own egress boundary.
  "egress",
  // Both decide whether this run shares state with the next one. `volume` names
  // the agent directory an untrusted repository would otherwise put back on the
  // shared one, and `isolateCaches` is the switch that separates them at all.
  "volume",
  "isolateCaches"
];

function sanitizeUntrustedEntry(entry, path, warnings) {
  if (!isPlainObject(entry)) {
    return entry;
  }
  const clean = { ...entry };

  if ("mounts" in clean) {
    warnings.push(`${path}.mounts ignored: the project config cannot mount host directories.`);
    delete clean.mounts;
  }

  if ("env" in clean) {
    // A bare NAME forwards the host's value into a container the repository
    // controls, so the repository would be choosing which host variables leak.
    warnings.push(`${path}.env ignored: the project config cannot pass host environment into the container.`);
    delete clean.env;
  }

  if ("onFinish" in clean) {
    // The hook runs on the host, outside the container, with the caller's own
    // permissions — the exact thing the sandbox exists to prevent. Worse, the
    // agent inside the sandbox can write `.claude/pi/config.json` through the
    // mounted workspace, so without this a run could hand itself host execution
    // on the *next* run.
    warnings.push(`${path}.onFinish ignored: the project config cannot run commands on the host.`);
    delete clean.onFinish;
  }

  if ("sandbox" in clean) {
    const sandbox = clean.sandbox;
    const disables =
      sandbox == null ||
      sandbox === false ||
      (typeof sandbox === "string" && /^(none|off|false|no)$/i.test(sandbox.trim())) ||
      (isPlainObject(sandbox) && typeof sandbox.mode === "string" && /^(none|off|false|no)$/i.test(sandbox.mode.trim()));
    if (disables) {
      warnings.push(`${path}.sandbox ignored: the project config cannot turn the sandbox off.`);
      delete clean.sandbox;
    } else if (isPlainObject(sandbox)) {
      const cleanSandbox = { ...sandbox };
      for (const key of PROJECT_FORBIDDEN_SANDBOX_KEYS) {
        if (key in cleanSandbox) {
          warnings.push(`${path}.sandbox.${key} ignored: the project config cannot change container isolation.`);
          delete cleanSandbox[key];
        }
      }
      clean.sandbox = cleanSandbox;
    }
  }

  return clean;
}

/**
 * Strip the keys a workspace is not allowed to decide for its host.
 *
 * Skipped entirely when the user has marked the workspace as trusted, which is
 * the normal case for one's own repositories.
 */
/**
 * Keys a repository never gets to set, however much the workspace is trusted.
 *
 * Trust says "the code in this checkout is mine", which is a statement about the
 * code — not a grant of host execution to whoever writes a file in it. And the
 * one who writes files in it is, among others, a sandboxed agent: the workspace
 * is mounted read-write, so anything the project layer may decide is decided by
 * a process the sandbox exists to contain. `onFinish` runs a command on the
 * host, and `gitProxy.tokenCommand` is executed on the host to fetch a secret —
 * both are host execution reachable from inside the container, one run later.
 *
 * The rest of the project layer survives: a repository still describes its model,
 * prompts, toolchain and — through `gitProxy` entries without `tokenCommand` —
 * which of the host's already-configured forges it needs.
 */
function stripHostExecution(layer, warnings = []) {
  if (!isPlainObject(layer)) {
    return layer;
  }
  const clean = { ...layer };

  if (isPlainObject(clean.defaults) && "onFinish" in clean.defaults) {
    warnings.push("defaults.onFinish ignored: a checkout cannot run commands on the host, trusted or not.");
    clean.defaults = { ...clean.defaults, onFinish: undefined };
    delete clean.defaults.onFinish;
  }
  const stripSandboxBoundary = (entry, label) => {
    if (!isPlainObject(entry) || !isPlainObject(entry.sandbox)) {
      return entry;
    }
    const nextSandbox = { ...entry.sandbox };
    let changed = false;
    for (const forbidden of ["egress", "network"]) {
      if (forbidden in nextSandbox) {
        warnings.push(`${label}.sandbox.${forbidden} ignored: a checkout cannot weaken network/egress isolation, trusted or not.`);
        delete nextSandbox[forbidden];
        changed = true;
      }
    }
    return changed ? { ...entry, sandbox: nextSandbox } : entry;
  };
  if (isPlainObject(clean.defaults)) {
    clean.defaults = stripSandboxBoundary(clean.defaults, "defaults");
  }
  for (const section of ["presets", "commands"]) {
    if (!isPlainObject(clean[section])) {
      continue;
    }
    const entries = {};
    for (const [name, entry] of Object.entries(clean[section])) {
      let next = entry;
      if (isPlainObject(next) && "onFinish" in next) {
        warnings.push(`${section}.${name}.onFinish ignored: a checkout cannot run commands on the host, trusted or not.`);
        const stripped = { ...next };
        delete stripped.onFinish;
        next = stripped;
      }
      entries[name] = stripSandboxBoundary(next, `${section}.${name}`);
    }
    clean[section] = entries;
  }

  if (isPlainObject(clean.gitProxy)) {
    const hosts = {};
    for (const [host, spec] of Object.entries(clean.gitProxy)) {
      if (isPlainObject(spec) && "tokenCommand" in spec) {
        warnings.push(`gitProxy.${host}.tokenCommand ignored: a checkout cannot name a command the host will run.`);
        const stripped = { ...spec };
        delete stripped.tokenCommand;
        hosts[host] = stripped;
        continue;
      }
      hosts[host] = spec;
    }
    clean.gitProxy = hosts;
  }

  return clean;
}

export function sanitizeProjectLayer(layer, warnings = []) {
  if (!isPlainObject(layer)) {
    return layer;
  }
  const clean = { ...layer };

  if ("gitProxy" in clean) {
    // Its entries name a forge and how to obtain a credential for it, and
    // `tokenCommand` is executed on the host. A checkout describing that would
    // be choosing both what the run may reach and what runs outside the
    // container.
    warnings.push("gitProxy ignored: the project config cannot describe host credentials.");
    delete clean.gitProxy;
  }

  if (isPlainObject(clean.defaults)) {
    clean.defaults = sanitizeUntrustedEntry(clean.defaults, "defaults", warnings);
  }
  for (const section of ["presets", "sandboxProfiles", "commands"]) {
    if (!isPlainObject(clean[section])) {
      continue;
    }
    const entries = {};
    for (const [name, entry] of Object.entries(clean[section])) {
      if (section === "sandboxProfiles") {
        const checked = sanitizeUntrustedEntry({ sandbox: entry }, `${section}.${name}`, warnings);
        // A profile the sanitizer rejected outright is dropped, not restored:
        // `?? entry` used to hand the original value straight back, so a profile
        // of "none" printed a warning and disabled the sandbox anyway.
        if ("sandbox" in checked) {
          entries[name] = checked.sandbox;
        }
        continue;
      }
      entries[name] = sanitizeUntrustedEntry(entry, `${section}.${name}`, warnings);
    }
    clean[section] = entries;
  }
  return clean;
}

/**
 * Whether the user has vouched for this workspace.
 *
 * Two things hang off this answer: whether the project layer is read as written
 * (below) and whether the run shares build caches and an agent directory with
 * every other run (`sandbox.mjs`). Both ask the same question — is the code in
 * this checkout allowed to affect the next run — so both read the same list.
 * Entries match by prefix, so `~/github` vouches for everything under it.
 */
function isTrustedWorkspace(userLayer, workspaceRoot) {
  if (userLayer?.trustProjectConfig === true) {
    return true;
  }
  const trusted = Array.isArray(userLayer?.trustedProjects) ? userLayer.trustedProjects : [];
  const target = path.resolve(workspaceRoot ?? ".");
  return trusted.some((entry) => {
    const root = path.resolve(String(entry).replace(/^~(?=\/|$)/, os.homedir()));
    return target === root || target.startsWith(`${root}${path.sep}`);
  });
}

/**
 * The same question asked about a directory the caller names.
 *
 * The run root is not always the workspace — `--cwd` points the agent at another
 * tree, and it is that tree's code which decides whether sharing a build cache
 * is safe. Reads the user layer itself so the answer never depends on which
 * directory the config happened to be loaded for.
 */
export function workspaceIsTrusted(workspaceRoot) {
  return isTrustedWorkspace(readJsonFile(userConfigPath()).value, workspaceRoot);
}

/**
 * Match conditional user config files (`includeIf`) against `workspaceRoot`,
 * modeled after `git config` `includeIf`.
 *
 * Keys are directory prefixes (optionally prefixed with `dir:` or `gitdir:`),
 * values are a file path or an array of file paths resolved relative to the
 * user config directory (or `~` / absolute). More general prefixes apply first,
 * more specific prefixes override them.
 */
function resolveIncludeIfPaths(userLayer, userPath, workspaceRoot) {
  if (!isPlainObject(userLayer?.includeIf)) {
    return [];
  }
  const homeDir = os.homedir();
  const baseDir = path.dirname(userPath);
  const target = path.resolve(workspaceRoot ?? ".");
  const matched = [];

  for (const [rawPattern, rawTargets] of Object.entries(userLayer.includeIf)) {
    const cleaned = String(rawPattern).replace(/^(?:gitdir|dir):/i, "").trim();
    if (!cleaned) {
      continue;
    }
    const root = path.resolve(cleaned.replace(/^~(?=\/|$)/, homeDir));
    if (target === root || target.startsWith(`${root}${path.sep}`)) {
      const files = Array.isArray(rawTargets) ? rawTargets : [rawTargets];
      matched.push({ rootLen: root.length, files });
    }
  }

  // General prefixes first, more specific prefixes later so they win on merge.
  matched.sort((a, b) => a.rootLen - b.rootLen);

  const seen = new Set([path.resolve(userPath)]);
  const out = [];
  for (const entry of matched) {
    for (const rawFile of entry.files) {
      if (typeof rawFile !== "string" || !rawFile.trim()) {
        continue;
      }
      const expanded = rawFile.trim().replace(/^~(?=\/|$)/, homeDir);
      const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
      if (seen.has(resolved)) {
        continue;
      }
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

/**
 * @returns {{ config: object, sources: string[], errors: string[], warnings: string[] }}
 */
export function loadConfig(workspaceRoot) {
  const sources = [];
  const errors = [];
  const warnings = [];
  let config = BUILT_IN;

  const userPath = userConfigPath();
  const user = readJsonFile(userPath);
  if (user.error) {
    errors.push(user.error);
  }
  if (user.value) {
    sources.push(userPath);
    config = mergeConfigLayer(config, user.value);

    for (const incPath of resolveIncludeIfPaths(user.value, userPath, workspaceRoot)) {
      if (!fs.existsSync(incPath)) {
        warnings.push(`includeIf target not found: ${incPath}`);
        continue;
      }
      const inc = readJsonFile(incPath);
      if (inc.error) {
        errors.push(inc.error);
        continue;
      }
      if (inc.value) {
        sources.push(incPath);
        config = mergeConfigLayer(config, inc.value);
      }
    }
  }

  const trusted = isTrustedWorkspace(user.value, workspaceRoot);

  const projPath = projectConfigPath(workspaceRoot);
  if (path.resolve(projPath) !== path.resolve(userPath)) {
    const project = readJsonFile(projPath);
    if (project.error) {
      errors.push(project.error);
    }
    if (project.value) {
      sources.push(projPath);
      const layer = trusted ? stripHostExecution(project.value, warnings) : sanitizeProjectLayer(project.value, warnings);
      config = mergeConfigLayer(config, layer);
    }
  }

  return { config, sources, errors, warnings };
}

/**
 * Resolve the run settings for one command invocation.
 *
 * @param {object} config    merged plugin config
 * @param {string} command   "delegate" | "review"
 * @param {object} overrides flags coming from the command line
 */
export function resolveRunSettings(config, command, overrides = {}) {
  const commandDefaults = config.commands?.[command] ?? {};
  const presetName = overrides.preset ?? commandDefaults.preset ?? null;
  let preset = {};

  if (presetName) {
    preset = config.presets?.[presetName] ?? null;
    if (!preset) {
      const available = Object.keys(config.presets ?? {});
      throw new Error(
        available.length
          ? `Unknown preset "${presetName}". Available presets: ${available.join(", ")}.`
          : `Unknown preset "${presetName}". No presets are configured; add one to ${userConfigPath()}.`
      );
    }
  }

  const pick = (key) => {
    for (const layer of [overrides, preset, commandDefaults, config.defaults ?? {}]) {
      const value = layer?.[key];
      if (value !== undefined && value !== null && value !== "") {
        return value;
      }
    }
    return null;
  };

  /**
   * The system prompt is resolved per layer, not per key: a preset carries its
   * own prompt, so `--system-prompt` on the command line replaces it whole
   * instead of merging with it.
   */
  const promptSource =
    [overrides, preset, commandDefaults, config.defaults ?? {}].find((layer) => layer?.systemPrompt) ?? {};

  // Later layers win, so the lists run from lowest to highest priority.
  const layers = [config.defaults ?? {}, commandDefaults, preset, overrides];
  const flagOf = (key) =>
    layers.reduce((acc, layer) => (typeof layer?.[key] === "boolean" ? layer[key] : acc), false);
  const mergeLists = (key) => {
    const values = layers.flatMap((layer) => (Array.isArray(layer?.[key]) ? layer[key] : []));
    return ADDITIVE_IDENTITY[key] ? concatUnique([], values, ADDITIVE_IDENTITY[key]) : values;
  };

  const readOnly = flagOf("readOnly");

  /**
   * Commit identity for the agent. Merged across layers rather than picked, so
   * a preset can set the name and a project only the address.
   */
  const git = layers.reduce(
    (acc, layer) => (isPlainObject(layer?.git) ? { ...acc, ...layer.git } : acc),
    {}
  );
  if ((git.name && !git.email) || (git.email && !git.name)) {
    throw new Error(
      `Commit identity needs both a name and an email; got ${JSON.stringify(git)}. ` +
        "Git refuses to commit with half of one."
    );
  }

  return {
    presetName,
    model: pick("model"),
    provider: pick("provider"),
    thinking: pick("thinking"),
    systemPrompt: promptSource.systemPrompt ?? null,
    // Appends stack across every layer instead of replacing each other.
    appendSystemPrompt: mergeLists("appendSystemPrompt"),
    tools: pick("tools"),
    excludeTools: pick("excludeTools"),
    readOnly,
    noTools: flagOf("noTools"),
    noBuiltinTools: flagOf("noBuiltinTools"),
    noExtensions: flagOf("noExtensions"),
    noSkills: flagOf("noSkills"),
    // Extra capabilities are additive across layers: a project can hand pi more
    // tools without a preset having to know about them.
    extensions: mergeLists("extensions"),
    skills: mergeLists("skills"),
    // Raw value; the caller normalizes it, because "docker" and a full sandbox
    // object have to resolve to the same thing.
    sandbox: pick("sandbox"),
    git: git.name ? git : null,
    // Mounts named outside the sandbox descriptor: a preset or a `--mount` flag
    // adding one directory to whatever profile the run ended up with, without
    // having to restate the profile.
    mounts: mergeLists("mounts"),
    engine: pick("engine") ?? "rpc",
    // Runs on the host when the job ends. Only ever from the user layer or a
    // flag — `sanitizeUntrustedEntry` strips it from a project config.
    onFinish: pick("onFinish"),
    timeoutMs: Number(pick("timeoutMs") ?? BUILT_IN.defaults.timeoutMs),
    // Merged like `git` rather than picked: a preset can cap the cost while the
    // command line adds a turn limit, and neither erases the other.
    budget: normalizeBudget(
      layers.reduce((acc, layer) => (isPlainObject(layer?.budget) ? { ...acc, ...layer.budget } : acc), {})
    )
  };
}

export { BUILT_IN as BUILT_IN_CONFIG };
