"use strict";

// A review should depend on the PR, the project and prsnooze's own config, not
// on the personal setup of whoever runs the host. These pin the parts of that:
// the isolation flags each provider is launched with (fresh and resumed), the
// explicit model, the personal-skill setting, and the setup record a job keeps.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

// Throwaway data home and a fake claude BEFORE the server is required, so
// nothing touches ~/.prsnooze or the real CLI.
const HOME = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-same-review-")), ".prsnooze");
const JOBS_DIR = path.join(HOME, "outputs", "jobs");
fs.mkdirSync(JOBS_DIR, { recursive: true });
const FAKE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-fake-claude-"));
const ARGS_FILE = path.join(FAKE_DIR, "args.txt");
const ENV_FILE = path.join(FAKE_DIR, "env.txt");
const FAKE_CLAUDE = path.join(FAKE_DIR, "claude");
fs.writeFileSync(FAKE_CLAUDE, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
printf '%s\\n' "$@" > '${ARGS_FILE}'
echo "$CLAUDE_CODE_DISABLE_AUTO_MEMORY" > '${ENV_FILE}'
if [ "$2" = "/model" ]; then echo "Current model: \\\`Sonnet 5.5 (default)\\\`"; exit 0; fi
echo '{"type":"system","subtype":"init","session_id":"sess-1","model":"claude-sonnet-5-5"}'
echo '{"type":"result","is_error":false,"result":"done","num_turns":1,"session_id":"sess-1","usage":{"output_tokens":3}}'
exit 0
`, { mode: 0o755 });

// A job saved before setup records existed: no provider, no reviewSetup.
const OLD_JOB = {
  id: "old-job-without-setup",
  prUrl: "https://github.com/owner/repo/pull/7",
  state: "done",
  createdAt: Date.now() - 60_000,
  finishedAt: Date.now() - 30_000,
  sessionId: "old-session",
  events: [{ kind: "log", message: "an old review" }],
};
fs.writeFileSync(path.join(JOBS_DIR, `${OLD_JOB.id}.json`), JSON.stringify(OLD_JOB));

process.env.PRSNOOZE_HOME = HOME;
process.env.REVIEW_PROVIDERS = "claude";
process.env.CLAUDE_BIN = FAKE_CLAUDE;
process.env.PRSNOOZE_SETTINGS_PASSWORD = "settings-secret";
delete process.env.CLAUDE_MODEL;

const { CLAUDE_ISOLATION_ARGS, claudeReviewArgs, claudeReviewEnv, runClaude } = require("../lib/claude-runner");
const { CODEX_ISOLATION_ARGS, codexReviewArgs } = require("../lib/providers/codex");
const { createProvider } = require("../lib/providers");
const { getModel, resetModelCache } = require("../lib/claude-model");
const { normalizeSettings, publicSettings } = require("../lib/instance-settings");
const { recordReviewSetup } = require("../lib/review-job");
const { start, jobs } = require("../server");

let server;
let base;
test.before(async () => {
  server = start(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { try { server.close(); } catch {} });

// --- launch flags --------------------------------------------------------

test("claude skips user settings, user CLAUDE.md and MCP on a fresh review", () => {
  const args = claudeReviewArgs({ prompt: "review it" });
  assert.deepEqual(args.slice(0, 2), ["-p", "review it"]);
  for (const flag of CLAUDE_ISOLATION_ARGS) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--setting-sources") + 1], "project,local");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--mcp-config"), "no MCP config at all, so no MCP servers");
  // These would break subscription login or drop the project's own CLAUDE.md.
  assert.ok(!args.includes("--bare"));
  assert.ok(!args.includes("--safe-mode"));
  assert.ok(!args.includes("--model"), "no model flag unless prsnooze's config names one");
  assert.equal(claudeReviewEnv({}).CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
});

test("claude resumes with the same flags, and the configured model when there is one", () => {
  const fresh = claudeReviewArgs({ prompt: "p", model: "opus" });
  const resumed = claudeReviewArgs({ prompt: "p", model: "opus", resumeSessionId: "sess-1" });
  assert.deepEqual(resumed.slice(0, 2), ["--resume", "sess-1"]);
  assert.deepEqual(resumed.slice(2), fresh);
  assert.equal(fresh[fresh.indexOf("--model") + 1], "opus");
});

test("runClaude really spawns with the isolation flags and env", async () => {
  const ee = runClaude({ promptText: "verify", cwd: FAKE_DIR, claudeBin: FAKE_CLAUDE, model: "sonnet", resumeSessionId: "sess-1" });
  const events = [];
  ee.on("event", (e) => events.push(e));
  await once(ee, "exit");
  const args = fs.readFileSync(ARGS_FILE, "utf8").trim().split("\n");
  assert.deepEqual(args.slice(0, 2), ["--resume", "sess-1"]);
  for (const flag of CLAUDE_ISOLATION_ARGS) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--model") + 1], "sonnet");
  assert.equal(fs.readFileSync(ENV_FILE, "utf8").trim(), "1");
  assert.equal(events.find((e) => e.kind === "result").sessionId, "sess-1");
});

test("codex ignores the user config and rules, fresh and resumed alike", () => {
  const fresh = codexReviewArgs({ prompt: "review it", model: "gpt-x" });
  const resumed = codexReviewArgs({ prompt: "review it", model: "gpt-x", resumeSessionId: "thread-1" });
  assert.deepEqual(fresh.slice(0, 1), ["exec"]);
  assert.deepEqual(resumed.slice(0, 2), ["exec", "resume"]);
  for (const args of [fresh, resumed]) {
    for (const flag of CODEX_ISOLATION_ARGS) assert.ok(args.includes(flag), flag);
    assert.equal(args[args.indexOf("--model") + 1], "gpt-x");
    assert.equal(args.at(-1), "review it");
  }
  assert.equal(resumed.at(-2), "thread-1");
  assert.ok(!codexReviewArgs({ prompt: "p" }).includes("--model"));
});

test("each provider declares its isolation, and Codex states what it cannot isolate", () => {
  const claude = createProvider("claude", { CLAUDE_MODEL: "opus" });
  assert.equal(claude.model, "opus", "CLAUDE_MODEL is the configured Claude model");
  assert.deepEqual(claude.isolation.args, [...CLAUDE_ISOLATION_ARGS]);
  assert.deepEqual(claude.isolation.gaps, []);
  assert.equal(createProvider("claude", {}).model, null);
  const codex = createProvider("codex", {});
  assert.deepEqual(codex.isolation.args, [...CODEX_ISOLATION_ARGS]);
  assert.ok(codex.isolation.gaps.some((g) => /AGENTS\.md/.test(g)));
});

// --- the model the Fable guard checks ---------------------------------------

test("the model check asks with the review's own flags and model", async () => {
  resetModelCache();
  const calls = [];
  const run = async (_bin, cmd, opts) => {
    calls.push({ cmd, ...opts });
    return opts.args.includes("--model") ? "Current model: `Fable 5.2`" : "Current model: `Sonnet 5.5 (default)`";
  };
  const plain = await getModel({ claudeBin: "claude", run });
  assert.equal(plain.name, "Sonnet 5.5");
  assert.equal(plain.isDefault, true);
  const pinned = await getModel({ claudeBin: "claude", model: "fable", run });
  assert.equal(pinned.name, "Fable 5.2", "a different configured model is a different reading, not the cached one");
  for (const call of calls) {
    for (const flag of CLAUDE_ISOLATION_ARGS) assert.ok(call.args.includes(flag), flag);
    assert.equal(call.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
    assert.notEqual(call.cwd, os.homedir(), "not from home, where project settings are the user's own");
  }
  assert.equal(calls[1].args[calls[1].args.indexOf("--model") + 1], "fable");
  resetModelCache();
});

// --- the personal skill setting ---------------------------------------------

test("the personal review skill is off unless the owner turns it on", () => {
  assert.equal(normalizeSettings({}).usePersonalReviewSkill, false);
  assert.equal(normalizeSettings({ usePersonalReviewSkill: "yes" }).usePersonalReviewSkill, false);
  assert.equal(normalizeSettings({ usePersonalReviewSkill: true }).usePersonalReviewSkill, true);
  const rules = publicSettings(normalizeSettings({})).reviewRules;
  assert.equal(rules.usePersonalReviewSkill, false);
  assert.deepEqual(rules.sensitivePathPatterns, []);
});

test("only the settings password can turn the personal skill on, and it persists", async () => {
  const post = (body) => fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const denied = await post({ password: "wrong", usePersonalReviewSkill: true });
  assert.equal(denied.status, 401);
  const config = await (await fetch(`${base}/api/config`)).json();
  assert.equal(config.reviewRules.usePersonalReviewSkill, false);

  const saved = await post({ password: "settings-secret", usePersonalReviewSkill: true });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).reviewRules.usePersonalReviewSkill, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(HOME, "settings.json"), "utf8")).usePersonalReviewSkill, true);

  const off = await post({ password: "settings-secret", usePersonalReviewSkill: false });
  assert.equal((await off.json()).reviewRules.usePersonalReviewSkill, false);
});

// --- the setup record ---------------------------------------------------------

test("a review records what it ran under, and a resume keeps the original skill", async () => {
  const provider = { ...createProvider("claude", { CLAUDE_BIN: FAKE_CLAUDE }) };
  const job = {};
  const emitted = [];
  const helpers = { emit: (e) => emitted.push(e) };
  const skill = {
    name: "review-pr",
    path: "/repo/.claude/skills/review-pr/SKILL.md",
    body: "PROJECT RULES",
    source: "project",
    ref: "origin/main",
    subordinate: null,
  };

  await recordReviewSetup(job, helpers, { provider, skill, includePersonal: false });
  const setup = job.reviewSetup;
  assert.equal(setup.provider, "claude");
  assert.equal(setup.cliVersion, "9.9.9 (Claude Code)");
  assert.equal(setup.modelRequested, null);
  assert.equal(setup.skill.source, "project");
  assert.equal(setup.skill.ref, "origin/main");
  assert.match(setup.skill.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(setup.personalSkill, { enabled: false, used: false, layer: null });
  assert.deepEqual(setup.isolation.args, [...CLAUDE_ISOLATION_ARGS]);
  assert.deepEqual(setup.isolation.env, ["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]);
  assert.equal(setup.resumed, false);
  assert.deepEqual(emitted.at(-1), { kind: "review_setup", setup });

  const firstSkill = setup.skill;
  await recordReviewSetup(job, helpers, { provider, skill: null, resumed: true });
  assert.equal(job.reviewSetup.resumed, true);
  assert.deepEqual(job.reviewSetup.skill, firstSkill);
});

test("a personal layer in use is recorded as such", async () => {
  const provider = { ...createProvider("claude", { CLAUDE_BIN: FAKE_CLAUDE }) };
  const job = {};
  const developer = { name: "review-pr", path: path.join(os.homedir(), ".claude/skills/review-pr/SKILL.md"), body: "MINE", source: "user" };
  await recordReviewSetup(job, { emit() {} }, {
    provider,
    skill: { name: "review-pr", path: "/r/SKILL.md", body: "PROJECT", source: "project", subordinate: developer },
    includePersonal: true,
  });
  assert.equal(job.reviewSetup.personalSkill.enabled, true);
  assert.equal(job.reviewSetup.personalSkill.used, true);
  assert.equal(job.reviewSetup.personalSkill.layer.source, "user");
  assert.match(job.reviewSetup.personalSkill.layer.path, /^~\//, "the home path is shortened, not stored in full");
});

test("the server keeps a review_setup event on the job", () => {
  const { queue } = require("../server");
  const setup = { provider: "claude", isolation: { args: [...CLAUDE_ISOLATION_ARGS] } };
  jobs.set("setup-job", { id: "setup-job", prUrl: "https://github.com/o/r/pull/1", state: "running", events: [] });
  queue.emit("job", { jobId: "setup-job", event: { kind: "review_setup", setup } });
  assert.deepEqual(jobs.get("setup-job").reviewSetup, setup);
  jobs.delete("setup-job");
});

test("a job saved before setup records existed still loads and renders", async () => {
  const response = await fetch(`${base}/api/jobs/${OLD_JOB.id}`);
  assert.equal(response.status, 200);
  const job = await response.json();
  assert.equal(job.id, OLD_JOB.id);
  assert.equal(job.provider, "claude", "an old job is still read as a Claude job");
  assert.equal(job.reviewSetup ?? null, null);
});
