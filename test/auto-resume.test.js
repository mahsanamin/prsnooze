"use strict";

// Auto-resume spends the host's plan with nobody watching. These tests pin
// that it only follows up on new commits, once per pushed head, and only on
// reviews that left something to fix.

const test = require("node:test");
const assert = require("node:assert");
const { createAutoResumer, pickCandidates } = require("../lib/auto-resume");

const NOW = Date.parse("2026-10-05T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

function job(over = {}) {
  return {
    id: "job-1",
    prUrl: "https://github.com/acme/app/pull/7",
    state: "done",
    outcome: "commented",
    sessionId: "session-1",
    createdAt: NOW - DAY,
    finishedAt: NOW - DAY + 60_000,
    ...over,
  };
}

const pushed = (head = "bbb") => ({
  resumable: true,
  code: "HAS_UPDATES",
  signals: { newCommitCount: 1, headMoved: true, headRefOid: head },
});

function setup({ jobs = [job()], assessment = pushed(), resume } = {}) {
  const resumed = [];
  const resumer = createAutoResumer({
    listJobs: () => jobs,
    hasSession: (j) => !!j.sessionId,
    assess: async () => (typeof assessment === "function" ? assessment() : assessment),
    resume: resume || (async (id, options) => { resumed.push({ id, options }); }),
    now: () => NOW,
  });
  return { resumer, resumed, jobs };
}

test("new commits after a commented review resume that review", async () => {
  const { resumer, resumed } = setup();
  await resumer.pollOnce();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].id, "job-1");
  assert.equal(resumed[0].options.requestedBy.source, "auto-resume");
  assert.equal(resumer.status().lastError, null);
});

test("each pushed head is followed up once", async () => {
  let head = "bbb";
  const { resumer, resumed } = setup({ assessment: () => pushed(head) });
  await resumer.pollOnce();
  await resumer.pollOnce();
  assert.equal(resumed.length, 1, "the same head must not resume twice");
  head = "ccc";
  await resumer.pollOnce();
  assert.equal(resumed.length, 2, "a later push is followed up again");
});

test("a reply without a push does not resume", async () => {
  const { resumer, resumed } = setup({
    assessment: { resumable: true, code: "HAS_UPDATES", signals: { newCommitCount: 0, headMoved: false, replyCount: 2 } },
  });
  await resumer.pollOnce();
  assert.equal(resumed.length, 0);
});

test("the resume gate still has the last word", async () => {
  const { resumer, resumed } = setup({
    assessment: { resumable: false, code: "APPROVED", signals: { newCommitCount: 3, headMoved: true, headRefOid: "x" } },
  });
  await resumer.pollOnce();
  assert.equal(resumed.length, 0);
});

test("a refused resume is retried on the next check", async () => {
  let refuse = true;
  const resumed = [];
  const { resumer } = setup({
    resume: async (id) => {
      if (refuse) throw new Error("This PRSnooze instance is not accepting new reviews.");
      resumed.push(id);
    },
  });
  await resumer.pollOnce();
  assert.match(resumer.status().lastError, /not accepting new reviews/);
  refuse = false;
  await resumer.pollOnce();
  assert.deepEqual(resumed, ["job-1"]);
  assert.equal(resumer.status().lastError, null);
});

test("only the newest finished review per PR with something to fix is a candidate", () => {
  const prState = (url) => (url.endsWith("/9") ? { state: "MERGED" } : { state: "OPEN" });
  const picked = pickCandidates([
    job({ id: "old", createdAt: NOW - 3 * DAY }),
    job({ id: "new", createdAt: NOW - DAY }),
    job({ id: "approved", prUrl: "https://github.com/acme/app/pull/2", outcome: "approved" }),
    job({ id: "failed", prUrl: "https://github.com/acme/app/pull/3", state: "failed" }),
    job({ id: "skipped", prUrl: "https://github.com/acme/app/pull/4", skipped: true }),
    job({ id: "no-session", prUrl: "https://github.com/acme/app/pull/5", sessionId: null }),
    job({ id: "stale", prUrl: "https://github.com/acme/app/pull/6", finishedAt: NOW - 30 * DAY }),
    job({ id: "running", prUrl: "https://github.com/acme/app/pull/8", state: "running" }),
    job({ id: "merged", prUrl: "https://github.com/acme/app/pull/9" }),
  ], { now: NOW, prState, hasSession: (j) => !!j.sessionId });
  assert.deepEqual(picked.map((j) => j.id), ["new"]);
});

test("after a restart the first check runs within a minute, not a whole interval later", () => {
  const resumer = createAutoResumer({ listJobs: () => [], hasSession: () => false, assess: async () => ({}), resume: async () => {}, now: () => NOW });
  resumer.configure({ enabled: true, intervalMinutes: 30, startup: true });
  assert.equal(resumer.status().nextRunAt, NOW + 60_000);
  resumer.configure({ enabled: true, intervalMinutes: 30 });
  assert.equal(resumer.status().nextRunAt, NOW + 30 * 60_000);
  resumer.stop();
});

test("a pass with nothing to check does not stop later passes", async () => {
  // A pass with no candidates hits no await, so it used to finish before
  // `running` was assigned and leave a settled promise there. Every later poll
  // then returned that promise and the watcher went quiet for good while its
  // timer kept firing.
  let clock = NOW;
  const jobs = [];
  const resumed = [];
  const resumer = createAutoResumer({
    listJobs: () => jobs,
    hasSession: (j) => !!j.sessionId,
    assess: async () => pushed(),
    resume: async (id) => { resumed.push(id); },
    now: () => clock,
  });
  await resumer.pollOnce();
  assert.equal(resumer.status().lastRunAt, NOW);
  clock += 60_000;
  jobs.push(job({ finishedAt: clock - 1000 }));
  await resumer.pollOnce();
  assert.equal(resumer.status().lastRunAt, NOW + 60_000);
  assert.deepEqual(resumed, ["job-1"]);
});

// A push that leaves the diff unchanged has nothing new to review.

function setupFp({ jobs, fingerprint, assessment = pushed("bbb") }) {
  const resumed = [];
  const persisted = [];
  const resumer = createAutoResumer({
    listJobs: () => jobs,
    hasSession: (j) => !!j.sessionId,
    assess: async () => assessment,
    fingerprint,
    resume: async (id, options) => { resumed.push({ id, options }); },
    persist: (j) => persisted.push({ ...j }),
    now: () => NOW,
  });
  return { resumer, resumed, persisted };
}

test("a push that leaves the diff unchanged is skipped, recorded, and not checked again", async () => {
  const jobs = [job({ diffFingerprint: { id: "fp-1", headSha: "aaa" } })];
  let calls = 0;
  const { resumer, resumed } = setupFp({
    jobs,
    fingerprint: async () => { calls += 1; return { id: "fp-1", headSha: "bbb" }; },
  });
  const result = await resumer.pollOnce();
  assert.equal(resumed.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(jobs[0].autoResumedAtSha, "bbb");
  assert.equal(jobs[0].autoResumeSkip.sha, "bbb");
  assert.match(jobs[0].autoResumeSkip.reason, /diff unchanged/);
  assert.equal(resumer.status().lastSkipped.length, 1);
  await resumer.pollOnce();
  assert.equal(calls, 1, "a handled head is not fingerprinted again");
});

test("a real change after the review still resumes", async () => {
  const jobs = [job({ diffFingerprint: { id: "fp-1", headSha: "aaa" } })];
  const { resumer, resumed } = setupFp({ jobs, fingerprint: async () => ({ id: "fp-2", headSha: "bbb" }) });
  await resumer.pollOnce();
  assert.equal(resumed.length, 1);
  assert.equal(jobs[0].autoResumeSkip, undefined);
});

test("an old job without a fingerprint resumes as before, without computing one", async () => {
  const jobs = [job()];
  let called = false;
  const { resumer, resumed } = setupFp({ jobs, fingerprint: async () => { called = true; return { id: "x" }; } });
  await resumer.pollOnce();
  assert.equal(resumed.length, 1);
  assert.equal(called, false);
});

test("a fingerprint that cannot be computed, or is for another head, resumes", async () => {
  const failing = [job({ diffFingerprint: { id: "fp-1" } })];
  const a = setupFp({ jobs: failing, fingerprint: async () => { throw new Error("fetch failed"); } });
  await a.resumer.pollOnce();
  assert.equal(a.resumed.length, 1);

  const raced = [job({ diffFingerprint: { id: "fp-1" } })];
  const b = setupFp({ jobs: raced, fingerprint: async () => ({ id: "fp-1", headSha: "ccc" }) });
  await b.resumer.pollOnce();
  assert.equal(b.resumed.length, 1, "a fingerprint of a newer head proves nothing about this one");
});

test("mention and manual resumes never consult the diff fingerprint", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const start = server.indexOf("async function resumeReviewJob(");
  const end = server.indexOf("\n}\n", start);
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(server.slice(start, end), /fingerprint/i);
  const mention = fs.readFileSync(path.join(__dirname, "..", "lib", "mention-watch.js"), "utf8");
  assert.doesNotMatch(mention, /fingerprint/i);
});
