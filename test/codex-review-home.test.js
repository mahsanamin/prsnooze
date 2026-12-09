"use strict";

// The opt-in separate Codex home (CODEX_REVIEW_HOME).
//
// Codex has no flag to skip $CODEX_HOME/AGENTS.md or its skills, so a Codex
// review depended on the host person's own ~/.codex. With the setting on,
// every Codex process PR Snooze's code starts (review, resume, model lookup,
// preflight login check) gets CODEX_HOME=<that folder>. Unset, nothing changes.
// A session lives in the home that created it, so a resume across a changed
// setting is refused rather than started against a session that is not there.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-codex-home-"));
const HOME = path.join(TMP, "data");
const JOBS_DIR = path.join(HOME, "outputs", "jobs");
const REVIEW_HOME = path.join(TMP, "review-home");
fs.mkdirSync(JOBS_DIR, { recursive: true });
fs.mkdirSync(REVIEW_HOME, { recursive: true });

// A fake codex that reports which CODEX_HOME it was started with, for every
// command PR Snooze's code runs.
const FAKE_CODEX = path.join(TMP, "codex");
fs.writeFileSync(FAKE_CODEX, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9"; exit 0; fi
if [ "$1" = "login" ]; then echo "Logged in from $CODEX_HOME"; exit 0; fi
if [ "$1" = "doctor" ]; then
  printf '{"checks":{"config.load":{"details":{"model":"%s"}}}}' "home:$CODEX_HOME"
  exit 0
fi
# exec / exec resume: announce a thread, answer with the home, finish.
echo '{"type":"thread.started","thread_id":"thread-1"}'
printf '{"type":"item.completed","item":{"type":"agent_message","text":"home:%s"}}\\n' "$CODEX_HOME"
echo '{"type":"turn.completed","usage":{}}'
`, { mode: 0o755 });

// Saved before this setting existed: a Codex job with no providerHome, and a
// Claude job with no provider field at all.
const OLD_CODEX_JOB = {
  id: "old-codex-job", provider: "codex", prUrl: "https://github.com/example/repo/pull/7",
  state: "done", finished: true, createdAt: Date.now() - 60_000, sessionId: "old-thread", events: [],
};
const OLD_CLAUDE_JOB = {
  id: "old-claude-job", prUrl: "https://github.com/example/repo/pull/8",
  state: "done", finished: true, createdAt: Date.now() - 60_000, sessionId: "old-session", events: [],
};
for (const job of [OLD_CODEX_JOB, OLD_CLAUDE_JOB]) {
  fs.writeFileSync(path.join(JOBS_DIR, `${job.id}.json`), JSON.stringify(job));
}

process.env.PRSNOOZE_HOME = HOME;
process.env.OUTPUTS_DIR = path.join(HOME, "outputs");
process.env.REVIEW_PROVIDERS = "codex";
process.env.DEFAULT_REVIEW_PROVIDER = "codex";
process.env.CODEX_BIN = FAKE_CODEX;
process.env.CODEX_REVIEW_HOME = REVIEW_HOME;
delete process.env.CODEX_MODEL;

const {
  createProvider, homeMismatch, providerHomeId,
} = require("../lib/providers");
const { CODEX_KNOWN_GAPS, codexHomeGaps } = require("../lib/providers/codex");
const { recordReviewSetup, runVerifyJob } = require("../lib/review-job");
const { start, jobs } = require("../server");

let server;
let base;
test.before(async () => {
  server = start(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { try { server.close(); } catch {} });

const withHome = (extra = {}) => createProvider("codex", { CODEX_BIN: FAKE_CODEX, CODEX_REVIEW_HOME: REVIEW_HOME, ...extra });
const withoutHome = () => createProvider("codex", { CODEX_BIN: FAKE_CODEX });

function runToEnd(provider, options) {
  return new Promise((resolve, reject) => {
    const texts = [];
    const ee = provider.run({ cwd: TMP, bin: provider.bin, model: provider.model, home: provider.home, ...options });
    ee.on("event", (e) => { if (e.kind === "assistant_text") texts.push(e.text); });
    ee.on("error", reject);
    ee.on("exit", () => resolve(texts.join("\n")));
  });
}

// --- settings ---------------------------------------------------------------

test("unset, the provider has no separate home and keeps today's gaps and hint", () => {
  const provider = withoutHome();
  assert.equal(provider.home, null);
  assert.deepEqual(provider.homeGaps(provider.home), [...CODEX_KNOWN_GAPS]);
  assert.equal(provider.authHint, "Run `codex login` once in a terminal to complete the login flow.");
  assert.equal(providerHomeId(provider), null);
});

test("set, the folder is resolved and the login hint names the exact command", () => {
  const provider = withHome();
  assert.equal(provider.home, path.resolve(REVIEW_HOME));
  assert.ok(provider.authHint.includes(`CODEX_HOME=${REVIEW_HOME} codex login`), provider.authHint);
  assert.match(providerHomeId(provider), /^[0-9a-f]{16}$/);
  assert.equal(providerHomeId(provider).includes(REVIEW_HOME), false);
});

test("a leading ~ in the setting means the user's home folder", () => {
  const provider = createProvider("codex", { CODEX_REVIEW_HOME: "~/.prsnooze/codex-home" });
  assert.equal(provider.home, path.join(os.homedir(), ".prsnooze", "codex-home"));
});

test("Claude has no home setting, whatever the environment says", () => {
  const claude = createProvider("claude", { CODEX_REVIEW_HOME: REVIEW_HOME });
  assert.equal(claude.home, null);
  assert.equal(homeMismatch({ provider: "claude" }, claude), null);
});

// --- every Codex process gets the home ----------------------------------------

test("a fresh review and a resume both run with CODEX_HOME set to the review home", async () => {
  const provider = withHome();
  assert.equal(await runToEnd(provider, { promptText: "review" }), `home:${REVIEW_HOME}`);
  assert.equal(
    await runToEnd(provider, { promptText: "again", resumeSessionId: "thread-1" }),
    `home:${REVIEW_HOME}`,
  );
});

test("unset, a review inherits CODEX_HOME from the server unchanged", async () => {
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(TMP, "persons-own-home");
  try {
    assert.equal(await runToEnd(withoutHome(), { promptText: "review" }), `home:${process.env.CODEX_HOME}`);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("the model lookup and the preflight login check use the review home", async () => {
  const provider = withHome();
  const model = await provider.getModel({ bin: provider.bin, model: null, home: provider.home });
  assert.deepEqual(model, { ok: true, name: `home:${REVIEW_HOME}`, isDefault: false });
  const auth = await provider.checkAuth({ bin: provider.bin, home: provider.home });
  assert.equal(auth, `Logged in from ${REVIEW_HOME} (separate review home)`);
});

test("the server's model route asks Codex with the review home", async () => {
  const data = await (await fetch(`${base}/api/model?provider=codex`)).json();
  assert.equal(data.name, `home:${REVIEW_HOME}`);
});

// --- gaps -------------------------------------------------------------------

test("a clean review home drops the home gaps; the person's ~/.agents/skills still counts", () => {
  const home = fs.mkdtempSync(path.join(TMP, "clean-"));
  const user = fs.mkdtempSync(path.join(TMP, "user-"));
  // Codex installs its own bundled skills here; they come with the CLI.
  fs.mkdirSync(path.join(home, "skills", ".system", "imagegen"), { recursive: true });
  assert.deepEqual(codexHomeGaps(home, { userHome: user }), []);

  fs.mkdirSync(path.join(user, ".agents", "skills", "mine"), { recursive: true });
  assert.deepEqual(codexHomeGaps(home, { userHome: user }), [
    "user skills in ~/.agents/skills are still listed (no CLI flag skips them)",
  ]);
});

test("an AGENTS.md or skills in the review home are still reported", () => {
  const home = fs.mkdtempSync(path.join(TMP, "dirty-"));
  const user = fs.mkdtempSync(path.join(TMP, "user-"));
  fs.writeFileSync(path.join(home, "AGENTS.md"), "x");
  fs.writeFileSync(path.join(home, "AGENTS.override.md"), "x");
  fs.mkdirSync(path.join(home, "skills", "review"), { recursive: true });
  assert.deepEqual(codexHomeGaps(home, { userHome: user }), [
    "AGENTS.md in the separate Codex review home is still loaded",
    "AGENTS.override.md in the separate Codex review home is still loaded",
    "skills in the separate Codex review home are still listed",
  ]);
});

test("the setup record says whether the separate home was used, never where it is", async () => {
  const job = {};
  await recordReviewSetup(job, { emit() {} }, { provider: withHome(), skill: null });
  assert.equal(job.reviewSetup.separateHome, true);
  assert.equal(JSON.stringify(job.reviewSetup).includes(REVIEW_HOME), false);

  const plain = {};
  await recordReviewSetup(plain, { emit() {} }, { provider: withoutHome(), skill: null });
  assert.equal(plain.reviewSetup.separateHome, false);
  assert.deepEqual(plain.reviewSetup.isolation.gaps, [...CODEX_KNOWN_GAPS]);
});

// --- resume -------------------------------------------------------------------

test("a resume is refused when the home setting changed since the review", () => {
  const set = withHome();
  const unset = withoutHome();
  const other = withHome({ CODEX_REVIEW_HOME: path.join(TMP, "another-home") });
  const reviewedWithHome = { provider: "codex", providerHome: providerHomeId(set) };
  const reviewedWithout = { provider: "codex", providerHome: null };
  const oldJob = { provider: "codex" };

  assert.equal(homeMismatch(reviewedWithHome, set), null);
  assert.equal(homeMismatch(reviewedWithout, unset), null);
  assert.equal(homeMismatch(oldJob, unset), null, "an old job ran with the default home");

  assert.match(homeMismatch(reviewedWithHome, unset), /cannot resume/);
  assert.match(homeMismatch(reviewedWithHome, other), /different CODEX_REVIEW_HOME/);
  assert.match(homeMismatch(reviewedWithout, set), /cannot resume/);
  assert.match(homeMismatch(oldJob, set), /cannot resume/);
});

test("the run itself refuses a resume across a changed home before any work", async () => {
  const job = { id: "verify-me", provider: "codex", sessionId: "thread-1", prUrl: "https://github.com/example/repo/pull/1" };
  const config = { providers: new Map([["codex", withHome()]]) };
  await assert.rejects(runVerifyJob(job, { emit() {} }, config), (e) => e.code === "HOME_CHANGED");
});

test("old saved jobs still load, and an old Codex job is not resumed into the new home", async () => {
  assert.ok(jobs.get(OLD_CODEX_JOB.id), "old Codex job loaded");
  assert.ok(jobs.get(OLD_CLAUDE_JOB.id), "old Claude job loaded");
  for (const url of [
    `/api/jobs/${OLD_CODEX_JOB.id}/verify`,
    `/api/remote/jobs/${OLD_CODEX_JOB.id}/resume`,
  ]) {
    const response = await fetch(`${base}${url}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force: true }),
    });
    assert.equal(response.status, 409, url);
    const body = await response.json();
    assert.equal(body.code, "HOME_CHANGED", url);
    assert.match(body.error, /Run a fresh review/);
    assert.equal(jobs.get(OLD_CODEX_JOB.id).state, "done", "nothing was queued");
  }
});
