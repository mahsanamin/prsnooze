"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { runUpdate, describeUpdate } = require("../lib/self-update");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull,
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

// An upstream repo and a clone of it, the way PR Snooze is installed.
function checkout() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-update-"));
  const upstream = path.join(base, "upstream");
  const clone = path.join(base, "clone");
  fs.mkdirSync(upstream);
  git(upstream, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(upstream, "package.json"), JSON.stringify({ name: "x", version: "1.2.3" }));
  fs.writeFileSync(path.join(upstream, "file.txt"), "one\n");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "first");
  git(base, "clone", "-q", upstream, clone);
  fs.mkdirSync(path.join(clone, "node_modules"));
  return { upstream, clone };
}
function publish(upstream, file, text) {
  fs.writeFileSync(path.join(upstream, file), text);
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", `change ${file}`);
}
// runUpdate shells out to git with the process environment.
const saved = {};
test.before(() => { for (const k of Object.keys(GIT_ENV)) { saved[k] = process.env[k]; process.env[k] = GIT_ENV[k]; } });
test.after(() => { for (const k of Object.keys(GIT_ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const never = () => { throw new Error("should not be called"); };

test("nothing new upstream: reports up to date and changes nothing", () => {
  const { clone } = checkout();
  const result = runUpdate({ root: clone, restart: true, installDeps: never, restartService: never });
  assert.equal(result.updated, false);
  assert.equal(result.restarted, false);
  assert.match(describeUpdate(result)[0], /already up to date \(version 1\.2\.3, commit [0-9a-f]{7}\)/);
});

test("a new commit is pulled, and npm ci is skipped when dependencies did not change", () => {
  const { upstream, clone } = checkout();
  publish(upstream, "file.txt", "two\n");
  const result = runUpdate({ root: clone, installDeps: never, restartService: never });
  assert.equal(result.updated, true);
  assert.equal(result.commits, 1);
  assert.equal(result.depsInstalled, false);
  assert.equal(result.to, git(upstream, "rev-parse", "HEAD"));
  assert.equal(fs.readFileSync(path.join(clone, "file.txt"), "utf8"), "two\n");
  const lines = describeUpdate(result).join("\n");
  assert.match(lines, /updated: 1 new commit /);
  assert.match(lines, /keeps the old code until it restarts/);
});

test("changed dependencies run npm ci, and --restart restarts after it", () => {
  const { upstream, clone } = checkout();
  publish(upstream, "package.json", JSON.stringify({ name: "x", version: "1.3.0" }));
  const order = [];
  const result = runUpdate({
    root: clone,
    restart: true,
    installDeps: (cwd) => { order.push(["deps", cwd]); return 0; },
    restartService: (cwd) => { order.push(["restart", cwd]); return 0; },
  });
  assert.deepEqual(order, [["deps", clone], ["restart", clone]]);
  assert.equal(result.depsInstalled, true);
  assert.equal(result.restarted, true);
  assert.equal(result.version, "1.3.0");
  assert.match(describeUpdate(result).join("\n"), /server was restarted/);
});

test("a failed npm ci or restart is reported, not hidden", () => {
  let { upstream, clone } = checkout();
  publish(upstream, "package.json", JSON.stringify({ name: "x", version: "2.0.0" }));
  assert.throws(() => runUpdate({ root: clone, installDeps: () => 1, restartService: never }), (e) => e.code === "DEPS_FAILED");

  ({ upstream, clone } = checkout());
  publish(upstream, "file.txt", "two\n");
  assert.throws(
    () => runUpdate({ root: clone, restart: true, installDeps: never, restartService: () => 1 }),
    (e) => e.code === "RESTART_FAILED",
  );
});

test("local changes to tracked files stop the update before anything is pulled", () => {
  const { upstream, clone } = checkout();
  publish(upstream, "file.txt", "two\n");
  fs.writeFileSync(path.join(clone, "file.txt"), "mine\n");
  fs.writeFileSync(path.join(clone, ".env"), "untracked files are fine\n");
  const before = git(clone, "rev-parse", "HEAD");
  assert.throws(() => runUpdate({ root: clone, installDeps: never, restartService: never }), (e) => {
    assert.equal(e.code, "LOCAL_CHANGES");
    assert.match(e.message, /file\.txt/);
    return true;
  });
  assert.equal(git(clone, "rev-parse", "HEAD"), before);
  assert.equal(fs.readFileSync(path.join(clone, "file.txt"), "utf8"), "mine\n");
});

test("a checkout that cannot fast-forward is left alone", () => {
  const { upstream, clone } = checkout();
  publish(upstream, "file.txt", "two\n");
  fs.writeFileSync(path.join(clone, "other.txt"), "local commit\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", "local");
  const before = git(clone, "rev-parse", "HEAD");
  assert.throws(() => runUpdate({ root: clone, installDeps: never, restartService: never }), (e) => e.code === "PULL_FAILED");
  assert.equal(git(clone, "rev-parse", "HEAD"), before);
});

test("a folder that is not a git checkout says so", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-update-plain-"));
  assert.throws(() => runUpdate({ root: dir }), (e) => {
    assert.equal(e.code, "NOT_A_CHECKOUT");
    assert.match(e.message, /docker-server rebuild/);
    return true;
  });
});

test("both CLIs refuse extra arguments to update without touching the checkout", () => {
  const { spawnSync } = require("node:child_process");
  const bin = (name) => path.join(__dirname, "..", "bin", name);
  let r = spawnSync(process.execPath, [bin("start.js"), "update", "now"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: prsnooze update/);
  r = spawnSync(process.execPath, [bin("snooze"), "update", "now"], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: snooze update/);
});
