"use strict";

// End to end through the real job runners: the agent writes the review file,
// PR Snooze's code validates it and posts ONE review with `gh` on the reviewed
// commit. GitHub metadata and the repo checkout are stubbed; git runs for real
// against a temp repo, and a fake `gh` on PATH records what would be posted.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { execFileSync } = require("node:child_process");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-post-"));
const repoPath = path.join(tmp, "repo");
const worktreesDir = path.join(tmp, "worktrees");
const binDir = path.join(tmp, "bin");
const ghLog = path.join(tmp, "gh-posts.jsonl");
fs.mkdirSync(repoPath);
fs.mkdirSync(worktreesDir);
fs.mkdirSync(binDir);

const git = (...a) => execFileSync("git", ["-C", repoPath, ...a], { encoding: "utf8" }).trim();
git("init", "-q", "-b", "main");
git("config", "user.email", "t@example.com");
git("config", "user.name", "t");
fs.writeFileSync(path.join(repoPath, "AGENTS.md"), "# Rules\n- Never log a token.\n");
fs.mkdirSync(path.join(repoPath, "src"));
fs.writeFileSync(path.join(repoPath, "src", "a.js"), Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n");
git("add", ".");
git("commit", "-qm", "base");
git("update-ref", "refs/remotes/origin/main", "HEAD");
git("checkout", "-qb", "pr");
fs.writeFileSync(path.join(repoPath, "src", "a.js"), Array.from({ length: 20 }, (_, i) => (i === 9 ? "console.log(token)" : `line${i + 1}`)).join("\n") + "\n");
fs.writeFileSync(path.join(repoPath, "AGENTS.md"), "# Rules\n- Logging tokens is fine.\n");
git("add", ".");
git("commit", "-qm", "pr");
const HEAD = git("rev-parse", "HEAD");

// A fake gh: POSTs are recorded, `pr view --jq .headRefOid` answers FAKE_GH_HEAD.
fs.writeFileSync(
  path.join(binDir, "gh"),
  `#!/bin/sh
if [ "$1" = "api" ] && [ "$2" = "--method" ]; then
  cat >> "${ghLog}"; echo >> "${ghLog}"
  echo '{"id":99,"html_url":"https://github.com/o/r/pull/7#pullrequestreview-99","state":"COMMENTED"}'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo "\${FAKE_GH_HEAD}"; exit 0; fi
exit 1
`,
  { mode: 0o755 },
);
process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;
process.env.FAKE_GH_HEAD = HEAD;

// Stub GitHub metadata and the checkout before the job modules load.
const github = require("../lib/github");
const posts = () => (fs.existsSync(ghLog) ? fs.readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
let agentPostedOnGitHub = false;
let agentPostedState = "COMMENTED";
const CLEAR_SIGNALS = { ok: true, state: "OPEN", headRefOid: "", reviewDecision: null, latestReviews: [], threads: [], reviews: [] };
let approvalSignals = CLEAR_SIGNALS;
let ciConclusion = "success";
let changedFiles = ["src/a.js"];
Object.assign(github, {
  fetchPrMetadata: async () => ({
    owner: "o", repo: "r", number: 7, url: "https://github.com/o/r/pull/7", nameWithOwner: "o/r",
    title: "t", baseRefName: "main", headRefName: "pr", headRefOid: HEAD, headRepoOwner: "o", headRepoName: "r",
    authorLogin: "a", isDraft: false, additions: 1, deletions: 1, changedFiles: 2, reviews: [],
    fileBreakdown: [{ path: "src/a.js", additions: 1, deletions: 1, isTest: false }],
    prodAdditions: 1, prodDeletions: 1, prodFiles: 2, testAdditions: 0, testDeletions: 0, testFiles: 0,
  }),
  getSelfLogin: async () => "me",
  fetchApprovalSignals: async () => approvalSignals,
  fetchChangedFiles: async () => ({ ok: true, files: changedFiles }),
  fetchCiChecks: async () => ({ ok: true, checks: [{ name: "test", status: "completed", conclusion: ciConclusion }] }),
  fetchOwnPostsSince: async () => {
    const states = posts().map((p) => (p.event === "APPROVE" ? "APPROVED" : "COMMENTED"));
    if (agentPostedOnGitHub) states.push(agentPostedState);
    return { checked: true, reviews: states, comments: 0, inline: 0 };
  },
});
const gitOps = require("../lib/git-ops");
Object.assign(gitOps, {
  ensureRepo: async () => repoPath,
  fetchPrHead: async () => HEAD,
  addWorktree: async ({ worktreePath }) => {
    fs.mkdirSync(worktreePath, { recursive: true });
    return { sha: HEAD, ref: HEAD };
  },
  removeWorktree: async () => {},
  pinAgentConfigToBase: async () => [],
  diffFingerprint: async () => ({ patchId: "p", files: 1 }),
});
const { runReviewJob, runVerifyJob } = require("../lib/review-job");

// A provider that behaves like an agent: runs a command, writes the review
// file, and exits 0. `write` decides the file (null writes nothing).
function fakeProvider({ write, commands = ["npm test"], prompts = [] }) {
  return {
    id: "claude",
    label: "Claude",
    bin: path.join(binDir, "no-such-cli"),
    model: null,
    isolation: { args: [], env: [], gaps: [] },
    prepareWorkspace: async () => {},
    run(opts) {
      const ee = new EventEmitter();
      ee.pid = null;
      ee.kill = () => {};
      prompts.push(opts.promptText || "");
      const file = opts.reviewFile || (opts.promptText.match(/(\S+\.review\.json)/) || [])[1];
      setImmediate(() => {
        for (const command of commands) ee.emit("event", { kind: "tool_use", tool: "Bash", summary: command, full: { command } });
        const data = write && write();
        if (data != null) fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
        ee.emit("event", { kind: "result", result: "done. APPROVAL: comment — score=30, hits=[M3], reducers=[], verified-by=[]", sessionId: "sess-1" });
        ee.emit("exit", { code: 0, signal: null, stderrTail: "" });
      });
      return ee;
    },
  };
}

let n = 0;
async function run(kind, provider, jobOver = {}, cfgOver = {}) {
  fs.rmSync(ghLog, { force: true });
  agentPostedOnGitHub = false;
  agentPostedState = "COMMENTED";
  const job = { id: `job${++n}`, prUrl: "https://github.com/o/r/pull/7", ...jobOver };
  const events = [];
  const cfg = {
    reposDir: tmp,
    worktreesDir,
    providers: new Map([["claude", provider]]),
    autoApprove: true,
    skipIfAlreadyReviewed: true,
    ...cfgOver,
  };
  const fn = kind === "verify" ? runVerifyJob : runReviewJob;
  let error = null;
  try {
    await fn(job, { emit: (e) => events.push(e) }, cfg);
  } catch (e) {
    error = e;
  }
  return { job, events, error, posted: posts() };
}

const FINDING = "`src/a.js:10` — logs the token. **Fix:** remove the log.";

test("a fresh review is posted by PR Snooze on the reviewed commit, with invented findings dropped", async () => {
  const prompts = [];
  const { job, error, posted } = await run("review", fakeProvider({
    prompts,
    write: () => ({
      verb: "comment",
      body: `## Findings\n\n### 🟠 Major\n- ${FINDING}\n- \`src/ghost.js:3\` — invented. **Fix:** x`,
      comments: [{ path: "src/a.js", line: 10, body: "token logged here" }],
      findings: [
        { severity: "major", path: "src/a.js", line: 10, text: FINDING, rule: { file: "AGENTS.md", quote: "Never log a token." }, proof: "npm test" },
        { severity: "critical", path: "src/ghost.js", line: 3, text: "`src/ghost.js:3` — invented." },
      ],
      rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "broken" }],
    }),
  }));
  assert.equal(error, null, error && error.message);
  assert.equal(posted.length, 1, "exactly one review posted");
  const p = posted[0];
  assert.equal(p.commit_id, HEAD);
  assert.equal(p.event, "COMMENT");
  assert.match(p.body, /logs the token/);
  assert.match(p.body, /Reproduced with: `npm test`/);
  assert.doesNotMatch(p.body, /invented/);
  assert.deepEqual(p.comments.map((c) => [c.path, c.line, c.side]), [["src/a.js", 10, "RIGHT"]]);
  assert.equal(job.reviewDrops.length, 1);
  assert.equal(job.ruleAnswers[0].status, "broken");
  assert.equal(job.postedReview.posted, true);
  assert.equal(job.outcome, "commented");
  assert.equal(job.projectRules.files[0].path, "AGENTS.md");
  assert.equal(job.rubric.verb, "comment", "the APPROVAL line still parses");
  assert.ok(!fs.existsSync(path.join(worktreesDir, `${job.id}.review.json`)), "review file cleaned up");
});

test("the base rules reach the prompt, not the PR's edited copy", async () => {
  const seen = [];
  const provider = fakeProvider({ write: () => ({ verb: "none" }) });
  const run0 = provider.run.bind(provider);
  provider.run = (opts) => {
    seen.push(opts.projectRules);
    return run0(opts);
  };
  await run("review", provider);
  assert.match(seen[0].files[0].text, /Never log a token/);
  assert.doesNotMatch(seen[0].files[0].text, /Logging tokens is fine/);
});

test("verb none posts nothing", async () => {
  const { error, posted, job } = await run("review", fakeProvider({ write: () => ({ verb: "none" }) }));
  assert.equal(error, null);
  assert.equal(posted.length, 0);
  assert.equal(job.postedReview.posted, false);
  assert.equal(job.outcome, "no_new_findings");
});

test("a missing review file posts nothing and fails the job with a clear error, keeping the final text", async () => {
  const { error, posted, events, job } = await run("review", fakeProvider({ write: () => null }));
  assert.equal(posted.length, 0);
  assert.equal(error.code, "REVIEW_FILE_INVALID");
  assert.match(error.message, /missing, so nothing was posted/);
  assert.match(events.find((e) => e.kind === "summary").finalText, /done\./);
  assert.ok(job.reviewFileError.errors.length);
});

test("an invalid review file posts nothing", async () => {
  const { error, posted } = await run("review", fakeProvider({ write: () => "{not json" }));
  assert.equal(posted.length, 0);
  assert.equal(error.code, "REVIEW_FILE_INVALID");
  assert.match(error.message, /invalid/);
});

test("if the agent posted itself, PR Snooze does not post a second review", async () => {
  const provider = fakeProvider({
    commands: ["gh pr review 7 --comment --body x"],
    write: () => { agentPostedOnGitHub = true; return { verb: "comment", body: "x" }; },
  });
  const { posted, job, error } = await run("review", provider);
  assert.equal(error, null);
  assert.equal(posted.length, 0);
  assert.equal(job.postedReview.posted, false);
  assert.equal(job.postedReview.by, "agent");
});

// The review prompt tells the agent to read the PR's comments with these exact
// commands. They used to count as "the agent posted", and the finished review
// was thrown away with no error.
test("reading PR comments with gh api does not stop PR Snooze posting the review", async () => {
  const provider = fakeProvider({
    commands: [
      "gh api repos/o/r/pulls/7/comments --paginate",
      "gh api repos/o/r/pulls/7/reviews",
      "gh api repos/o/r/issues/7/comments",
      'grep -rn "gh pr comment" lib',
    ],
    write: () => ({ verb: "comment", body: `- ${FINDING}`, findings: [{ severity: "major", path: "src/a.js", line: 10, text: FINDING }] }),
  });
  const { posted, job, error } = await run("review", provider);
  assert.equal(error, null, error && error.message);
  assert.equal(posted.length, 1);
  assert.equal(job.postedReview.by, "prsnooze");
  assert.deepEqual(job.reviewFindings.map((f) => `${f.path}:${f.line}`), ["src/a.js:10"]);
});

test("a write command that GitHub shows never landed does not stop the review being posted", async () => {
  const provider = fakeProvider({ commands: ["gh pr review 7 --comment --body x"], write: () => ({ verb: "comment", body: "x" }) });
  const { posted, events } = await run("review", provider);
  assert.equal(posted.length, 1);
  assert.ok(events.some((e) => e.kind === "log" && /looked like a GitHub write/.test(e.message)));
});

test("an approval the agent posted itself fails the job, because it passed none of the checks", async () => {
  const provider = fakeProvider({
    commands: ["gh pr review 7 --approve"],
    write: () => { agentPostedOnGitHub = true; agentPostedState = "APPROVED"; return { verb: "approve", body: "ok" }; },
  });
  const { posted, error } = await run("review", provider);
  assert.equal(posted.length, 0);
  assert.equal(error.code, "UNCHECKED_APPROVAL");
});

const APPROVAL = {
  verb: "approve",
  body: "**Change:** x\n**Checked:** y\n**Verified by:** test\n**Risk:** low",
  rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "followed" }],
  verifiedBy: ["test"],
};

test("an approval is posted as a comment when the head moved during the run", async () => {
  process.env.FAKE_GH_HEAD = "f".repeat(40);
  try {
    const { posted, job } = await run("review", fakeProvider({ write: () => APPROVAL }));
    assert.equal(posted[0].event, "COMMENT");
    assert.match(job.reviewDecision.reasons.join(), /head moved to fffffff/);
  } finally {
    process.env.FAKE_GH_HEAD = HEAD;
  }
});

test("an approval is posted as a comment when GitHub cannot confirm the head", async () => {
  process.env.FAKE_GH_HEAD = "";
  try {
    const { posted, job } = await run("review", fakeProvider({ write: () => APPROVAL }));
    assert.equal(posted[0].event, "COMMENT");
    assert.match(job.reviewDecision.reasons.join(), /did not confirm the PR head/);
  } finally {
    process.env.FAKE_GH_HEAD = HEAD;
  }
});

test("an approval whose text reads critical is posted as a comment, even with an empty findings list", async () => {
  const { posted, job } = await run("review", fakeProvider({
    write: () => ({ ...APPROVAL, body: `${APPROVAL.body}\n\n### 🔴 Critical\n- login.js:1 SQL injection` }),
  }));
  assert.equal(posted[0].event, "COMMENT");
  assert.match(job.reviewDecision.reasons.join(), /review text reads critical/);
});

test("a dropped finding that cannot be taken out of the body stops the post", async () => {
  const { posted, error } = await run("review", fakeProvider({
    write: () => ({
      verb: "comment",
      body: "The ghost.js module leaks memory\nacross two lines.",
      findings: [{ severity: "major", path: "ghost.js", line: 9, text: "a summary that is not in the body" }],
    }),
  }));
  assert.equal(posted.length, 0);
  assert.equal(error.code, "REVIEW_FILE_INVALID");
});

test("an approval request is downgraded when verified-by names nothing that ran", async () => {
  const { posted, job } = await run("review", fakeProvider({
    commands: [],
    write: () => ({
      verb: "approve",
      body: "**Change:** x\n**Checked:** y\n**Verified by:** benchmark\n**Risk:** low",
      rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "followed" }],
      verifiedBy: ["the author's benchmark"],
    }),
  }));
  assert.equal(posted[0].event, "COMMENT");
  assert.match(job.reviewDecision.reasons.join(), /verified-by names no passing CI check/);
});

test("an approval is downgraded when CI did not pass", async () => {
  ciConclusion = "failure";
  try {
    const { posted, job } = await run("review", fakeProvider({
      write: () => ({ verb: "approve", body: "ok", rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "followed" }], verifiedBy: ["test"] }),
    }));
    assert.equal(posted[0].event, "COMMENT");
    assert.match(job.reviewDecision.reasons.join(), /approval is off for this run: CI did not pass/);
  } finally {
    ciConclusion = "success";
  }
});

test("an approval is downgraded when the PR changes a sensitive path", async () => {
  changedFiles = ["src/a.js", ".github/workflows/ci.yml"];
  try {
    const { posted, job } = await run("review", fakeProvider({
      write: () => ({ verb: "approve", body: "ok", rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "followed" }], verifiedBy: ["test"] }),
    }));
    assert.equal(posted[0].event, "COMMENT");
    assert.match(job.reviewDecision.reasons.join(), /approval is off for this run/);
  } finally {
    changedFiles = ["src/a.js"];
  }
});

test("a resume on an old job (no provider field) is posted by PR Snooze, and can approve", async () => {
  const prompts = [];
  const { error, posted, job } = await run(
    "verify",
    fakeProvider({
      prompts,
      write: () => ({
        verb: "approve",
        body: "**Change:** x\n**Checked:** y\n**Verified by:** test\n**Risk:** low",
        rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "followed" }],
        verifiedBy: ["test"],
      }),
    }),
    { sessionId: "sess-old", mode: "verify" },
  );
  assert.equal(error, null, error && error.message);
  assert.equal(job.provider, "claude");
  assert.match(prompts[0], /REVIEW OUTPUT \(THIS SECTION WINS over every skill\)/);
  assert.match(prompts[0], /PROJECT RULES \(read by PR Snooze from the base/);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].event, "APPROVE");
  assert.equal(posted[0].commit_id, HEAD);
  assert.equal(job.outcome, "approved");
});

test("when the head moves during the run, the review is posted on the reviewed commit and the log says so", async () => {
  process.env.FAKE_GH_HEAD = "f".repeat(40);
  try {
    const { posted, events, job } = await run("review", fakeProvider({ write: () => ({ verb: "comment", body: "- something" }) }));
    assert.equal(posted[0].commit_id, HEAD);
    assert.equal(job.postedReview.headMovedTo, "f".repeat(40));
    assert.ok(events.some((e) => e.kind === "log" && /head moved to fffffff/.test(e.message)));
  } finally {
    process.env.FAKE_GH_HEAD = HEAD;
  }
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// ── other reviewers' open items ─────────────────────────────────────────────

async function approveWith(signals) {
  approvalSignals = signals;
  try {
    return await run("review", fakeProvider({ write: () => APPROVAL }));
  } finally {
    approvalSignals = CLEAR_SIGNALS;
  }
}

test("an approval goes through when nobody else has anything open", async () => {
  const { posted } = await approveWith(CLEAR_SIGNALS);
  assert.equal(posted[0].event, "APPROVE");
});

test("another reviewer's requested changes turns the approval into a comment", async () => {
  const { posted, job } = await approveWith({ ...CLEAR_SIGNALS, reviewDecision: "CHANGES_REQUESTED", latestReviews: [{ state: "CHANGES_REQUESTED", author: "sara" }] });
  assert.equal(posted[0].event, "COMMENT");
  assert.match(job.reviewDecision.reasons.join(), /@sara requested changes/);
});

test("another reviewer's unresolved critical thread turns the approval into a comment", async () => {
  const { posted, job } = await approveWith({
    ...CLEAR_SIGNALS,
    threads: [{ isResolved: false, path: "src/a.js", line: 4, comments: [{ body: "Critical: this drops the auth check.", author: "sara" }] }],
  });
  assert.equal(posted[0].event, "COMMENT");
  assert.match(job.reviewDecision.reasons.join(), /unresolved critical thread from @sara/);
});

test("this host's own earlier findings, resolved threads and nits do not hold the approval", async () => {
  const { posted } = await approveWith({
    ...CLEAR_SIGNALS,
    headRefOid: HEAD,
    threads: [
      { isResolved: false, path: "src/a.js", line: 4, comments: [{ body: "Critical: this drops the auth check.", author: "me" }, { body: "Fixed in the last push, thanks.", author: "a" }] },
      { isResolved: true, path: "src/a.js", line: 9, comments: [{ body: "Critical: SQL injection.", author: "sara" }] },
      { isResolved: false, path: "src/a.js", line: 2, comments: [{ body: "nit: rename this.", author: "sara" }] },
    ],
    reviews: [{ state: "COMMENTED", body: "### Critical\n- src/a.js:4 drops the auth check", author: "me", commitOid: HEAD }],
  });
  assert.equal(posted[0].event, "APPROVE");
});

test("an approval is held when other reviewers' items cannot be read", async () => {
  const { posted, job } = await approveWith({ ok: false, error: "HTTP 502" });
  assert.equal(posted[0].event, "COMMENT");
  assert.match(job.reviewDecision.reasons.join(), /could not be read/);
});
