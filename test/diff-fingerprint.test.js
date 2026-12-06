"use strict";

// The diff fingerprint decides whether auto-resume follows up a push. It must
// stay the same for pushes that do not change what the PR changes, and move
// for any push that does. Runs real git in a throwaway repository.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { diffFingerprint } = require("../lib/git-ops");
const { recordDiffFingerprint } = require("../lib/review-job");

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-fp-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  const write = (file, text) => fs.writeFileSync(path.join(dir, file), text);
  git("init", "-q", "-b", "main");
  write("app.js", "one\ntwo\nthree\n");
  write("other.js", "a\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "feature");
  write("app.js", "one\nTWO\nthree\n");
  git("commit", "-qam", "change");
  return { dir, git, write };
}

const fp = (dir) => diffFingerprint({ repoPath: dir, baseRef: "main", headRef: "feature" });

test("merging the base in leaves the fingerprint unchanged", async () => {
  const { dir, git, write } = makeRepo();
  const before = await fp(dir);
  git("checkout", "-q", "main");
  write("other.js", "a\nb\n");
  git("commit", "-qam", "base moves on");
  git("checkout", "-q", "feature");
  git("merge", "-q", "--no-edit", "main");
  const after = await fp(dir);
  assert.equal(after.id, before.id);
  assert.notEqual(after.headSha, before.headSha);
});

test("an empty commit leaves the fingerprint unchanged", async () => {
  const { dir, git } = makeRepo();
  const before = await fp(dir);
  git("commit", "-q", "--allow-empty", "-m", "nudge");
  assert.equal((await fp(dir)).id, before.id);
});

test("a rebase onto a newer base that changes nothing keeps the fingerprint", async () => {
  const { dir, git, write } = makeRepo();
  const before = await fp(dir);
  git("checkout", "-q", "main");
  write("other.js", "a\nb\n");
  git("commit", "-qam", "base moves on");
  git("checkout", "-q", "feature");
  git("rebase", "-q", "main");
  assert.equal((await fp(dir)).id, before.id);
});

test("a real change moves the fingerprint", async () => {
  const { dir, git, write } = makeRepo();
  const before = await fp(dir);
  write("app.js", "one\nTWO\nthree\nfour\n");
  git("commit", "-qam", "more");
  assert.notEqual((await fp(dir)).id, before.id);
});

test("a whitespace-only change moves the fingerprint", async () => {
  const { dir, git, write } = makeRepo();
  const before = await fp(dir);
  write("app.js", "one\n  TWO\nthree\n");
  git("commit", "-qam", "indent");
  assert.notEqual((await fp(dir)).id, before.id);
});

test("a base change next to the PR's lines shifts line numbers without moving the fingerprint", async () => {
  const { dir, git, write } = makeRepo();
  write("app.js", "one\nTWO\nthree\n" + Array.from({ length: 20 }, (_, i) => `line${i}`).join("\n") + "\n");
  git("commit", "-qam", "longer file");
  const before = await fp(dir);
  git("checkout", "-q", "main");
  write("other.js", "a\nb\n");
  git("commit", "-qam", "unrelated base change");
  git("checkout", "-q", "feature");
  git("merge", "-q", "--no-edit", "main");
  assert.equal((await fp(dir)).id, before.id);
});

test("a failed fingerprint leaves the job without one instead of failing the review", async () => {
  const { dir } = makeRepo();
  const job = {};
  const logs = [];
  await recordDiffFingerprint(job, { repoPath: dir, baseBranch: "no-such-branch", headRef: "feature", log: (m) => logs.push(m) });
  assert.equal(job.diffFingerprint, null);
  assert.match(logs.join("\n"), /Could not fingerprint/);

  await recordDiffFingerprint(job, { repoPath: dir, baseBranch: "main", headRef: null, log: () => {} });
  assert.equal(job.diffFingerprint, null);
});
