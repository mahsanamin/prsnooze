#!/usr/bin/env node
"use strict";

const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileP = promisify(execFile);

const ROOT = path.resolve(__dirname, "..");
const ENV_FILE = path.join(ROOT, ".env");
const ENV_EXAMPLE = path.join(ROOT, ".env.example");

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  orange: "\x1b[38;5;208m",
};

function banner() {
  process.stdout.write(`
${c.orange}${c.bold}     👀  prsnooze${c.reset}  ${c.dim}— PR reviews that happen while you sleep${c.reset}

`);
}

function warning() {
  const commands = configuredProviders()
    .map((provider) => provider.dangerousCommand)
    .filter(Boolean);
  const command = commands.join(" or ") || "an AI reviewer without approval prompts";
  process.stdout.write(
    `${c.yellow}${c.bold}⚠️  WARNING — read this before exposing the URL ⚠️${c.reset}\n` +
      `  prsnooze runs ${c.bold}${command}${c.reset}. The reviewer\n` +
      `  has full file/network/tool access in the worktree without\n` +
      `  confirmation prompts.\n\n` +
      `  - Anyone who can reach the URL can trigger an AI review session.\n` +
      `  - Use a ${c.bold}fine-grained GitHub PAT${c.reset} scoped to read PRs and write\n` +
      `    review comments on the repos you actually want reviewed. Avoid\n` +
      `    classic "all-repos admin" tokens.\n` +
      `  - Do NOT expose to the public internet without auth (LAN/Tailscale).\n` +
      `  - Run on a machine you don't mind seeing networked actions from.\n\n` +
      `  ${c.bold}Use at your own risk.${c.reset}\n\n`,
  );
}

const args = new Set(process.argv.slice(2));
const FLAG_HELP = args.has("-h") || args.has("--help");
const FLAG_CHECK = args.has("--check");
const FLAG_NO_CHECK = args.has("--no-check");
// Run the checks, report what failed, start anyway. This is what the
// background and supervised starts use (bin/prsnooze-service, launchd,
// systemd): at boot there is nobody reading the terminal, and refusing to
// start over a check that needs the network would leave the team with no
// prsnooze until someone noticed.
const FLAG_CHECK_WARN = args.has("--check-warn");

// `prsnooze update [--restart]`: pull the newest code for this checkout. It
// never starts a server.
if (process.argv[2] === "update") {
  const extra = process.argv.slice(3).filter((arg) => arg !== "--restart");
  if (extra.length) {
    process.stderr.write(`${c.red}unknown argument: ${extra.join(" ")}${c.reset}\nusage: prsnooze update [--restart]\n`);
    process.exit(2);
  }
  const { runUpdate, describeUpdate } = require(path.join(ROOT, "lib", "self-update.js"));
  try {
    const result = runUpdate({
      root: ROOT,
      restart: process.argv.includes("--restart"),
      log: (line) => console.log(`${c.dim}${line}${c.reset}`),
    });
    for (const line of describeUpdate(result)) console.log(line);
    process.exit(0);
  } catch (e) {
    process.stderr.write(`${c.red}${e.message}${c.reset}\n`);
    process.exit(1);
  }
}

// Anything else is a mistake, such as `prsnooze ls`. Say so and stop: starting
// a server nobody asked for is the wrong answer to a mistyped command.
const KNOWN_ARGS = new Set(["-h", "--help", "--check", "--no-check", "--check-warn"]);
const unknownArgs = [...args].filter((arg) => !KNOWN_ARGS.has(arg));
if (unknownArgs.length) {
  process.stderr.write(
    `${c.red}unknown ${unknownArgs.length > 1 ? "arguments" : "argument"}: ${unknownArgs.join(" ")}${c.reset}\n` +
      `prsnooze starts the server and takes only --check, --check-warn, --no-check and --help,\n` +
      `or \`prsnooze update\` to get the newest version.\n` +
      `To list or use other instances, run \`snooze\` (for example \`snooze ls\`).\n`,
  );
  process.exit(2);
}

if (FLAG_HELP) {
  console.log(`Usage: npm start [-- --check | --check-warn | --no-check]

  (no args)     Run preflight checks and start the server.
  --check       Run preflight checks only and exit (don't start server).
  --check-warn  Run preflight checks, report failures, start anyway.
  --no-check    Skip preflight checks and start anyway.
  -h, --help    Show this help.

  prsnooze update [--restart]
                Get the newest version of this checkout (git pull --ff-only,
                and npm ci when dependencies changed). --restart also restarts
                the background server, which stops reviews in progress.

To keep it running in the background, and after a reboot, use
bin/prsnooze-service instead (start / stop / restart / status / install).
`);
  process.exit(0);
}

(async () => {
  banner();
  await ensureEnvFile();
  applyEnvFile();
  if (!FLAG_CHECK) await guardSecondInstance();
  warning();

  if (!FLAG_NO_CHECK) {
    const ok = await runPreflight();
    if (!ok && !FLAG_CHECK_WARN) {
      console.log(
        `\n${c.red}${c.bold}preflight failed.${c.reset} Fix the issues above, then re-run.\n` +
          `${c.dim}You can also run \`npm start -- --no-check\` to skip these checks (not recommended).${c.reset}\n`,
      );
      process.exit(1);
    }
    if (!ok) {
      console.log(
        `\n${c.yellow}${c.bold}preflight failed, starting anyway${c.reset} ${c.dim}(--check-warn).${c.reset}\n` +
          `${c.dim}Reviews that need the failing piece will fail until it's fixed.${c.reset}\n`,
      );
    }
    if (FLAG_CHECK) {
      console.log(`\n${c.green}all checks passed.${c.reset}\n`);
      process.exit(0);
    }
  }

  console.log(`\n${c.bold}starting server${c.reset}\n`);
  // Hand off to server.js in this process so signals (Ctrl-C) work as expected.
  // server.js only auto-listens when run directly (node server.js); required as
  // a module it exports start(), so call it explicitly here — asking for the
  // config summary, which this path is the main audience for. Default port, so
  // server.js keeps deciding what that is.
  require(path.join(ROOT, "server.js")).start(undefined, { banner: true });
})().catch((e) => {
  console.error(`${c.red}startup error:${c.reset}`, e);
  process.exit(1);
});

// ---------- one server at a time ----------

// prsnooze can be started four ways (this script in a terminal, the same script
// detached, launchd, systemd) and any of them can be run on top of a server
// that is already up. Binding twice fails with a raw EADDRINUSE stack trace,
// which reads like a broken install rather than "it's already working". So ask
// the port first, and turn the two answers into plain instructions.
async function guardSecondInstance() {
  const { probe, resolvePort } = require(path.join(ROOT, "lib", "instance.js"));
  const port = resolvePort({ root: ROOT });
  const found = await probe(port);

  if (found.state === "prsnooze") {
    console.log(
      `${c.green}${c.bold}prsnooze is already running${c.reset} at ${c.bold}${found.url}${c.reset}` +
        `${found.host ? ` ${c.dim}(host: ${found.host})${c.reset}` : ""}\n\n` +
        `  Nothing was started, and the one already running was left alone.\n` +
        `  ${c.dim}To bounce it:  bin/prsnooze-service restart${c.reset}\n` +
        `  ${c.dim}To stop it:    bin/prsnooze-service stop${c.reset}\n`,
    );
    process.exit(0);
  }

  if (found.state === "foreign") {
    console.log(
      `${c.red}${c.bold}port ${port} is already taken${c.reset} by something that isn't prsnooze` +
        `${found.reason ? ` ${c.dim}(${found.reason})${c.reset}` : ""}.\n\n` +
        `  Free that port, or set a different ${c.bold}PORT${c.reset} in ${c.dim}.env${c.reset}, then start again.\n`,
    );
    process.exit(1);
  }
}

// ---------- preflight ----------

async function runPreflight() {
  console.log(`${c.bold}preflight checks${c.reset}\n`);

  const dataHome = resolveDataHome();
  const providers = configuredProviders();
  const requestedDefault = String(envSetting("DEFAULT_REVIEW_PROVIDER", "claude")).toLowerCase();
  const effectiveDefault = providers.some((provider) => provider.id === requestedDefault)
    ? requestedDefault
    : providers[0]?.id;
  const providerChecks = providers.flatMap((provider) => {
    const required = provider.id === effectiveDefault;
    return [
      {
        name: `${provider.label} CLI on PATH`,
        run: async () => {
          const { stdout } = await execFileP(provider.bin, ["--version"]);
          return stdout.trim().split("\n")[0];
        },
        hint: provider.installHint,
        required,
      },
      ...(provider.checkAuth
        ? [{
            name: `${provider.label} is logged in`,
            run: () => provider.checkAuth({ bin: provider.bin, home: provider.home || null }),
            hint: provider.authHint,
            required,
          }]
        : []),
    ];
  });
  const checks = [
    {
      name: "Node.js ≥ 20",
      run: async () => {
        const major = parseInt(process.versions.node.split(".")[0], 10);
        if (major < 20) throw new Error(`have ${process.version}, need ≥ 20`);
        return process.version;
      },
      hint: "Install Node 20+ (https://nodejs.org or via nvm).",
    },
    {
      name: "git on PATH",
      run: async () => {
        const { stdout } = await execFileP("git", ["--version"]);
        return stdout.trim();
      },
      hint: "Install git: https://git-scm.com/downloads",
    },
    {
      name: "at least one review provider configured",
      run: async () => {
        if (!providers.length) throw new Error("REVIEW_PROVIDERS contains no supported provider ids");
        return providers.map((provider) => provider.label).join(", ");
      },
      hint: "Set REVIEW_PROVIDERS to one or more supported ids, such as `claude,codex`.",
    },
    ...providerChecks,
    {
      name: "gh CLI on PATH",
      run: async () => {
        const { stdout } = await execFileP("gh", ["--version"]);
        return stdout.trim().split("\n")[0];
      },
      hint: "Install GitHub CLI: https://cli.github.com",
    },
    {
      name: "gh is authenticated",
      run: async () => {
        try {
          // gh auth status writes to stderr; we just need exit code.
          await execFileP("gh", ["auth", "status"]);
          return "ok";
        } catch (e) {
          throw new Error(e.stderr?.trim() || e.message);
        }
      },
      hint: "Run `gh auth login` and pick the GitHub.com account this server should review as.",
    },
    transport() === "ssh"
      ? {
          name: "GitHub SSH reachable",
          run: async () => {
            // ssh -T git@github.com exits 1 on success (with the welcome
            // message). Accept exit 1 with the right message; anything else is
            // a real failure.
            const out = await new Promise((resolve) => {
              execFile(
                "ssh",
                ["-T", "-o", "StrictHostKeyChecking=accept-new", "-o", "BatchMode=yes", "git@github.com"],
                { timeout: 8000 },
                (err, stdout, stderr) => resolve({ err, stdout, stderr }),
              );
            });
            const text = (out.stderr || "") + (out.stdout || "");
            if (/successfully authenticated/i.test(text)) return "authenticated";
            if (/Permission denied/i.test(text)) {
              // The failure that actually bites: this passes in a terminal,
              // whose ssh-agent holds the unlocked key, and fails as a
              // background service, which gets a different agent with nothing
              // in it. Say which of the two this run is, because "add a key to
              // GitHub" is the wrong advice for a key that is already there.
              const err = new Error(`permission denied (${await describeAgent()})`);
              err.hint =
                "You are on PRSNOOZE_GIT_TRANSPORT=ssh. A service never sees the ssh-agent your " +
                "shell started, so save the key's passphrase once (macOS: " +
                "`ssh-add --apple-use-keychain ~/.ssh/<your-key>`), or drop the setting and let " +
                "prsnooze use the gh token over HTTPS, which needs no key at all.";
              throw err;
            }
            if (/Host key verification failed/i.test(text))
              throw new Error("host key verification failed");
            throw new Error(text.split("\n")[0] || "unexpected ssh error");
          },
          hint: "Add an SSH key to your GitHub account: https://github.com/settings/keys",
        }
      : {
          name: "git can clone and fetch (https, via the gh token)",
          run: async () => {
            // Exactly what git will ask when it fetches: hand the credential
            // helper a github.com request and see whether a token comes back.
            // This is the check that has to pass in the *service's* environment,
            // and unlike SSH it has no agent to depend on.
            const gh = process.env.GH_BIN || "gh";
            const answer = await askCredentialHelper(gh);
            if (!/^password=\S/m.test(answer)) {
              const err = new Error("gh returned no token for github.com");
              err.hint =
                "Run `gh auth login` (or `gh auth refresh`) so gh holds a token that can read the " +
                "repos you want reviewed.";
              throw err;
            }
            const user = (answer.match(/^username=(.+)$/m) || [])[1];
            return user ? `as ${user}` : "ok";
          },
          hint: "Run `gh auth login` so gh holds a token git can use.",
        },
    {
      name: `data dir writable (${tildify(dataHome)})`,
      run: async () => {
        await fsp.mkdir(dataHome, { recursive: true });
        const probe = path.join(dataHome, ".write-probe");
        await fsp.writeFile(probe, "ok");
        await fsp.unlink(probe);
        return "ok";
      },
      hint: `Make sure you can read/write ${dataHome}, or set PRSNOOZE_HOME to a path you own.`,
    },
  ];

  let allOk = true;
  for (const ch of checks) {
    process.stdout.write(`  ${ch.name}... `);
    try {
      const detail = await ch.run();
      console.log(`${c.green}ok${c.reset} ${c.dim}${detail || ""}${c.reset}`);
    } catch (e) {
      const required = ch.required !== false;
      if (required) allOk = false;
      console.log(required
        ? `${c.red}fail${c.reset}`
        : `${c.yellow}unavailable${c.reset} ${c.dim}(optional provider)${c.reset}`);
      console.log(`    ${required ? c.red : c.yellow}${e.message}${c.reset}`);
      const hint = e.hint || ch.hint;
      if (hint) console.log(`    ${c.dim}hint: ${hint}${c.reset}`);
    }
  }
  return allOk;
}

// Build the providers from the same registry and .env values server.js uses.
// A future adapter (such as AGY) only needs to add its metadata to the registry;
// startup does not need another provider-specific branch.
function configuredProviders() {
  const { DEFINITIONS, createProvider, providerIds } = require(path.join(ROOT, "lib", "providers"));
  const ids = providerIds(envSetting("REVIEW_PROVIDERS", ""));
  return ids.map((id) => {
    const def = DEFINITIONS[id];
    const env = { ...process.env };
    env[def.binEnv] = envSetting(def.binEnv, def.defaultBin);
    if (def.modelEnv) env[def.modelEnv] = envSetting(def.modelEnv, "");
    if (def.homeEnv) env[def.homeEnv] = envSetting(def.homeEnv, "");
    return createProvider(id, env);
  }).filter(Boolean);
}

// Which transport lib/git-ops will use. Read the same two places it does, in
// the same order, so the check can never test a path the server won't take.
// .env is consulted directly because server.js only loads it after preflight.
function transport() {
  const { readEnvFile } = require(path.join(ROOT, "lib", "instance.js"));
  const raw =
    process.env.PRSNOOZE_GIT_TRANSPORT || readEnvFile(ENV_FILE).PRSNOOZE_GIT_TRANSPORT || "https";
  return String(raw).toLowerCase() === "ssh" ? "ssh" : "https";
}

function envSetting(key, fallback = "") {
  const { readEnvFile } = require(path.join(ROOT, "lib", "instance.js"));
  return process.env[key] || readEnvFile(ENV_FILE)[key] || fallback;
}

// Preflight launches the provider CLIs before server.js is required. Load the
// same .env values into this process first so credentials intended for a
// headless service (for example CLAUDE_CODE_OAUTH_TOKEN) reach the auth probe
// as well as the eventual review process. Explicit process environment still
// wins, matching server.js.
function applyEnvFile() {
  const { readEnvFile } = require(path.join(ROOT, "lib", "instance.js"));
  for (const [key, value] of Object.entries(readEnvFile(ENV_FILE))) {
    if (!(key in process.env)) process.env[key] = value;
  }
}

// Ask `gh auth git-credential` for github.com the way git would.
function askCredentialHelper(gh) {
  return new Promise((resolve) => {
    const child = execFile(gh, ["auth", "git-credential", "get"], { timeout: 8000 }, (err, stdout) =>
      resolve(err ? "" : stdout),
    );
    child.stdin.end("protocol=https\nhost=github.com\n\n");
  });
}

// What the ssh-agent in THIS environment holds. `ssh-add -l` exits 0 with a
// list, 1 for a reachable agent with nothing in it, and 2 when there is no
// agent to talk to at all.
async function describeAgent() {
  return await new Promise((resolve) => {
    execFile("ssh-add", ["-l"], { timeout: 5000 }, (err, stdout) => {
      if (err && err.code === 2) return resolve("no ssh-agent in this environment");
      if (err) return resolve("ssh-agent holds no keys");
      const n = stdout.trim().split("\n").filter(Boolean).length;
      resolve(`ssh-agent holds ${n} key${n === 1 ? "" : "s"}, none accepted`);
    });
  });
}

function resolveDataHome() {
  // Mirror server.js precedence (env > default), without loading .env yet —
  // .env loads in server.js after preflight passes.
  return path.resolve(
    process.env.PRSNOOZE_HOME || path.join(os.homedir(), ".prsnooze"),
  );
}

function tildify(p) {
  const home = os.homedir();
  return p.startsWith(home) ? "~" + p.slice(home.length) : p;
}

// ---------- .env bootstrap ----------

async function ensureEnvFile() {
  if (fs.existsSync(ENV_FILE)) return;
  if (!fs.existsSync(ENV_EXAMPLE)) return;
  await fsp.copyFile(ENV_EXAMPLE, ENV_FILE);
  console.log(
    `${c.yellow}note:${c.reset} created ${c.dim}.env${c.reset} from ${c.dim}.env.example${c.reset} (first run). Edit it if you want to override defaults.`,
  );
}
