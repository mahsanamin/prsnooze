"use strict";

// `prsnooze update` and `snooze update`: bring this checkout to the newest
// code on its branch.
//
// PR Snooze is installed as a git clone (see "Update an existing installation"
// in the README), so updating is a fast-forward pull, plus `npm ci` when the
// dependencies changed. It never merges, rebases or discards anything: a
// checkout with local changes, or one that cannot fast-forward, is reported
// and left alone.
//
// A running server keeps the old code until it restarts, and a restart stops
// the reviews in progress. So the restart is opt-in (`--restart`).

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const GIT_TIMEOUT_MS = 120_000;
const NPM_TIMEOUT_MS = 10 * 60_000;
const RESTART_TIMEOUT_MS = 5 * 60_000;

function fail(message, code = "UPDATE_FAILED") {
  const err = new Error(message);
  err.code = code;
  return err;
}

function capture(cmd, args, { cwd, timeout }) {
  const r = spawnSync(cmd, args, { cwd, timeout, encoding: "utf8" });
  if (r.error) throw fail(`could not run ${cmd}: ${r.error.message}`);
  return { status: r.status, stdout: (r.stdout || "").trimEnd(), stderr: (r.stderr || "").trimEnd() };
}

// Shown to the person as it runs: npm and the service script print progress.
function passthrough(cmd, args, { cwd, timeout }) {
  const r = spawnSync(cmd, args, { cwd, timeout, stdio: "inherit" });
  if (r.error) throw fail(`could not run ${cmd}: ${r.error.message}`);
  return r.status;
}

function readVersion(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version || null;
  } catch {
    return null;
  }
}

/**
 * Update the checkout at `root`. Returns
 * { updated, from, to, version, commits, depsInstalled, restarted }.
 * Throws an Error with a plain message when it cannot update.
 */
function runUpdate({
  root,
  restart = false,
  log = () => {},
  installDeps = (cwd) => passthrough("npm", ["ci"], { cwd, timeout: NPM_TIMEOUT_MS }),
  restartService = (cwd) => passthrough(path.join(cwd, "bin", "prsnooze-service"), ["restart"], { cwd, timeout: RESTART_TIMEOUT_MS }),
} = {}) {
  const git = (...args) => capture("git", args, { cwd: root, timeout: GIT_TIMEOUT_MS });

  if (!fs.existsSync(path.join(root, ".git"))) {
    throw fail(
      `${root} is not a git checkout, so there is nothing to pull.\n` +
        "With Docker, run `git pull --ff-only` and `bin/docker-server rebuild` on the host instead.",
      "NOT_A_CHECKOUT",
    );
  }
  const head = git("rev-parse", "HEAD");
  if (head.status !== 0) throw fail(`could not read the current commit: ${head.stderr}`);
  const from = head.stdout;

  // Tracked files only: an untracked .env or data folder is normal.
  const dirty = git("status", "--porcelain", "--untracked-files=no");
  if (dirty.status !== 0) throw fail(`could not read the checkout's state: ${dirty.stderr}`);
  if (dirty.stdout) {
    throw fail(
      "This checkout has local changes, so it was left alone:\n" +
        dirty.stdout.split("\n").slice(0, 10).map((line) => `  ${line}`).join("\n") +
        "\nCommit or undo them, then run the update again.",
      "LOCAL_CHANGES",
    );
  }

  log("checking for a newer version...");
  const pull = git("pull", "--ff-only");
  if (pull.status !== 0) {
    throw fail(
      `git pull --ff-only failed, so nothing was changed:\n${pull.stderr || pull.stdout || "no output"}`,
      "PULL_FAILED",
    );
  }
  const to = git("rev-parse", "HEAD").stdout;
  const version = readVersion(root);
  if (to === from) {
    return { updated: false, from, to, version, commits: 0, depsInstalled: false, restarted: false };
  }

  const commits = Number(git("rev-list", "--count", `${from}..${to}`).stdout) || 0;
  const changed = git("diff", "--name-only", from, to).stdout.split("\n");
  const depsChanged = changed.includes("package.json") || changed.includes("package-lock.json");
  let depsInstalled = false;
  if (depsChanged || !fs.existsSync(path.join(root, "node_modules"))) {
    log("dependencies changed, running npm ci...");
    const status = installDeps(root);
    if (status !== 0) {
      throw fail(
        "The code was updated, but `npm ci` failed. Run `npm ci` in the repo folder before using it.",
        "DEPS_FAILED",
      );
    }
    depsInstalled = true;
  }

  let restarted = false;
  if (restart) {
    log("restarting the server...");
    const status = restartService(root);
    if (status !== 0) {
      throw fail(
        "The code was updated, but the server did not restart. Run `bin/prsnooze-service restart`.",
        "RESTART_FAILED",
      );
    }
    restarted = true;
  }
  return { updated: true, from, to, version, commits, depsInstalled, restarted };
}

/** The lines both CLIs print for a finished update. */
function describeUpdate(result) {
  const at = `${result.version ? `version ${result.version}, ` : ""}commit ${result.to.slice(0, 7)}`;
  if (!result.updated) return [`already up to date (${at}).`];
  const lines = [
    `updated: ${result.commits} new commit${result.commits === 1 ? "" : "s"} (${at}).`,
  ];
  if (result.depsInstalled) lines.push("dependencies were reinstalled.");
  lines.push(
    result.restarted
      ? "the server was restarted and is running the new code."
      : "A server that is already running keeps the old code until it restarts. " +
        "When no reviews are running, run `bin/prsnooze-service restart` (Docker: `bin/docker-server rebuild`).",
  );
  return lines;
}

module.exports = { runUpdate, describeUpdate };
