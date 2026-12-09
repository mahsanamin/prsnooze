"use strict";

const { execFile, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { runClaude, CLAUDE_ISOLATION_ARGS, CLAUDE_ISOLATION_ENV } = require("../claude-runner");
const { ensureWorkspaceTrusted } = require("../claude-trust");
const { getUsage: getClaudeUsage } = require("../claude-usage");
const { getModel: getClaudeModel } = require("../claude-model");
const crypto = require("node:crypto");
const { runCodex, CODEX_ISOLATION_ARGS, CODEX_KNOWN_GAPS, codexHomeGaps } = require("./codex");
const { getModel: getCodexModel } = require("./codex-model");

const execFileP = promisify(execFile);

const DEFINITIONS = {
  claude: {
    id: "claude",
    label: "Claude",
    defaultBin: "claude",
    binEnv: "CLAUDE_BIN",
    modelEnv: "CLAUDE_MODEL",
    run: (options) => runClaude({ ...options, claudeBin: options.bin }),
    prepareWorkspace: (dir, options) => ensureWorkspaceTrusted(dir, options),
    projectSkillDirs: [".claude/skills"],
    userSkillDirs: [".claude/skills"],
    getUsage: ({ bin, force = false }) => getClaudeUsage({ claudeBin: bin, force }),
    getModel: ({ bin, model = null, force = false }) => getClaudeModel({ claudeBin: bin, model, force }),
    // Claude has no separate review home: no home setting, no home gaps.
    homeEnv: null,
    isolation: {
      args: [...CLAUDE_ISOLATION_ARGS],
      env: Object.keys(CLAUDE_ISOLATION_ENV),
      gaps: [],
    },
    dangerousCommand: "claude --dangerously-skip-permissions",
    installHint: "Install Claude Code (https://claude.com/claude-code) and ensure `claude --version` works.",
    // `claude auth status` is authoritative and prints JSON with a loggedIn
    // flag. This used to check only that ~/.claude/ existed, which still
    // passes once an OAuth session expires: preflight reported "Claude is
    // logged in" while every review died on "OAuth session expired and could
    // not be refreshed". A check that cannot fail is not a check.
    checkAuth: async ({ bin }) => {
      // `claude auth status` prints its JSON even when it exits non-zero, so
      // read stdout off the error too. That is how a service with no keychain
      // access reports itself: {"loggedIn": false, "authMethod": "none"}.
      let out = "";
      try {
        out = (await execFileP(bin, ["auth", "status"], { timeout: 15_000 })).stdout;
      } catch (e) {
        out = e?.stdout || "";
        if (!out) {
          const why = String(e?.stderr || e?.message || e).replace(/\s+/g, " ").trim().slice(0, 160);
          throw new Error(`could not run \`${bin} auth status\`: ${why || "no output"}`);
        }
      }

      let info = null;
      try {
        info = JSON.parse(out);
      } catch {}
      // Never report "ok" on an unconfirmed session. Every review needs this
      // auth, so a green tick here on a broken host is worse than no check:
      // it sends the host looking for the fault in prsnooze instead.
      if (!info) throw new Error(`\`${bin} auth status\` returned nothing usable, so auth is unconfirmed`);
      if (!info.loggedIn) {
        throw new Error(
          `claude reports authMethod "${info.authMethod || "none"}", so every review will fail. ` +
            `If \`claude auth status\` works in your own terminal but not here, this process cannot ` +
            `reach the login keychain, which is what happens under launchd or systemd. ` +
            `See "Keep it running" in the README.`,
        );
      }
      return [info.email, info.subscriptionType && `${info.subscriptionType} plan`]
        .filter(Boolean)
        .join(", ") || "logged in";
    },
    authHint:
      "Run `claude auth login` in a terminal. If that already works but this check does not, " +
      "the server cannot reach the keychain: see \"Keep it running\" in the README.",
  },
  codex: {
    id: "codex",
    label: "Codex",
    defaultBin: "codex",
    binEnv: "CODEX_BIN",
    modelEnv: "CODEX_MODEL",
    // `home` is CODEX_REVIEW_HOME when the owner opted in (see homeEnv), else
    // null and the CLI uses its own CODEX_HOME, exactly as before.
    run: ({ home = null, ...options }) => runCodex({ ...options, codexHome: home }),
    prepareWorkspace: async () => {},
    // Claude locations remain fallbacks so a host can use one established
    // review playbook with both providers during migration.
    projectSkillDirs: [".agents/skills", ".codex/skills", ".claude/skills"],
    userSkillDirs: [".agents/skills", ".codex/skills", ".claude/skills"],
    getUsage: null,
    getModel: ({ home = null, ...options } = {}) => getCodexModel({ ...options, codexHome: home }),
    // Opt-in separate Codex home. Codex 0.172 has no flag to skip
    // $CODEX_HOME/AGENTS.md or its skills, so the only way to keep the host's
    // own ~/.codex out of a review is to point CODEX_HOME somewhere else. The
    // owner logs in there once; PR Snooze's code never copies anything into it.
    homeEnv: "CODEX_REVIEW_HOME",
    isolation: {
      args: [...CODEX_ISOLATION_ARGS],
      env: [],
      gaps: [...CODEX_KNOWN_GAPS],
    },
    // What this run still inherits from the CLI's home: the fixed known gaps
    // with the person's own home, or only what the separate home really holds.
    homeGaps: (home) => (home ? codexHomeGaps(home) : [...CODEX_KNOWN_GAPS]),
    dangerousCommand: "codex exec --dangerously-bypass-approvals-and-sandbox",
    installHint: "Install Codex CLI and ensure `codex --version` works.",
    checkAuth: async ({ bin, home = null }) => {
      const env = home ? { ...process.env, CODEX_HOME: home } : process.env;
      const { stdout, stderr } = await execFileP(bin, ["login", "status"], { env, timeout: 15_000 });
      const line = (stdout || stderr).trim().split("\n")[0] || "ok";
      return home ? `${line} (separate review home)` : line;
    },
    authHint: "Run `codex login` once in a terminal to complete the login flow.",
    // Codex refuses a CODEX_HOME that does not exist, so the hint creates it
    // first (private: it will hold the login).
    authHintFor: (home) =>
      `CODEX_REVIEW_HOME is set, so reviews log in from that folder, not from your own ~/.codex. ` +
      `Run this once in a terminal (the mkdir only if the folder does not exist yet):\n` +
      `      mkdir -m 700 -p ${shellQuote(home)}\n` +
      `      CODEX_HOME=${shellQuote(home)} codex login`,
  },
};

function shellQuote(value) {
  const s = String(value);
  return /^[A-Za-z0-9_./~@%+=:,-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

function createProvider(id, env = process.env) {
  const def = DEFINITIONS[id];
  if (!def) return null;
  const rawHome = def.homeEnv ? String(env[def.homeEnv] || "").trim() : "";
  // A .env value is not shell-expanded, so expand a leading ~ here rather than
  // resolve "~/x" against the server's own folder.
  const expanded = rawHome === "~" || rawHome.startsWith("~/") ? path.join(os.homedir(), rawHome.slice(1)) : rawHome;
  const home = expanded ? path.resolve(expanded) : null;
  return {
    ...def,
    bin: env[def.binEnv] || def.defaultBin,
    model: def.modelEnv ? env[def.modelEnv] || null : null,
    home,
    authHint: home && def.authHintFor ? def.authHintFor(home) : def.authHint,
  };
}

// Which CLI home a review ran with, as stored on the job: null for the CLI's
// own default home, else a short hash of the folder. The path itself is not
// stored; the hash is enough to tell that the setting changed.
function providerHomeId(provider) {
  if (!provider?.home) return null;
  return crypto.createHash("sha256").update(provider.home).digest("hex").slice(0, 16);
}

// A resume continues a session that lives in the CLI home the review ran
// with. If the home setting changed since, the session is not there. Returns
// a reason string when the resume must be refused, null when it may go on.
// A job saved before this field existed ran with the default home.
function homeMismatch(job, provider) {
  if (!provider?.homeEnv) return null;
  const stored = job?.providerHome ?? null;
  const current = providerHomeId(provider);
  if (stored === current) return null;
  const was = stored ? `a separate ${provider.homeEnv}` : `the CLI's own default home`;
  const now = current
    ? (stored ? `a different ${provider.homeEnv}` : `${provider.homeEnv}`)
    : `the CLI's own default home (${provider.homeEnv} is unset)`;
  return (
    `This review's ${provider.label} session was created with ${was}, and reviews now use ${now}. ` +
    `The session is not in the current home, so it cannot resume. Run a fresh review, ` +
    `or set ${provider.homeEnv} back to what it was.`
  );
}

function providerIds(value = process.env.REVIEW_PROVIDERS) {
  const raw = value == null || value.trim() === "" ? Object.keys(DEFINITIONS) : value.split(",");
  return [...new Set(raw.map((id) => id.trim().toLowerCase()).filter((id) => DEFINITIONS[id]))];
}

async function isProviderAvailable(provider) {
  try {
    await execFileP(provider.bin, ["--version"], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

// The CLI's own version line, for a job's setup record. Never throws: an
// unreadable version is recorded as null, not guessed.
async function getProviderVersion(provider, { timeoutMs = 5000 } = {}) {
  try {
    const { stdout, stderr } = await execFileP(provider.bin, ["--version"], { timeout: timeoutMs });
    return (stdout || stderr || "").trim().split("\n")[0] || null;
  } catch {
    return null;
  }
}

function isProviderAvailableSync(provider) {
  return getProviderVersionSync(provider) !== null;
}

function getProviderVersionSync(provider) {
  const result = spawnSync(provider.bin, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return null;
  return (result.stdout || result.stderr || "").trim().split("\n")[0] || "available";
}

function discoverProvidersSync({ env = process.env, ids = providerIds(env.REVIEW_PROVIDERS) } = {}) {
  return ids
    .map((id) => createProvider(id, env))
    .filter((provider) => provider && isProviderAvailableSync(provider));
}

async function discoverProviders({ env = process.env, ids = providerIds(env.REVIEW_PROVIDERS) } = {}) {
  const providers = ids.map((id) => createProvider(id, env)).filter(Boolean);
  const available = await Promise.all(providers.map(async (provider) => ({
    provider,
    available: await isProviderAvailable(provider),
  })));
  return available.filter((entry) => entry.available).map((entry) => entry.provider);
}

function getProvider(id, { env = process.env } = {}) {
  return createProvider(id || "claude", env);
}

module.exports = {
  DEFINITIONS,
  homeMismatch,
  providerHomeId,
  createProvider,
  discoverProviders,
  discoverProvidersSync,
  getProvider,
  getProviderVersion,
  getProviderVersionSync,
  isProviderAvailable,
  isProviderAvailableSync,
  providerIds,
};
