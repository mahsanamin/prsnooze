"use strict";

// A private, empty folder PR Snooze's code owns, to run a provider CLI from
// when no repository is involved.
//
// The Claude `/model` check runs with the review's isolation flags, and those
// still load project settings (`--setting-sources project,local`). Run from a
// shared folder such as the system temp directory, a `.claude/settings.json`
// (hooks) or `CLAUDE.md` that another local user planted there would be loaded
// by the check. So the check runs from a folder under PRSNOOZE_HOME that only
// this user can write to, and that holds nothing at all.
//
// Fails closed: anything here that cannot be confirmed throws, and the caller
// reports the model as unavailable.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PRIVATE_MODE = 0o700;

function resolveDataHome(env = process.env) {
  return path.resolve(env.PRSNOOZE_HOME || path.join(os.homedir(), ".prsnooze"));
}

function refuse(dir, why) {
  const err = new Error(`refusing to use ${dir} as a private folder: ${why}`);
  err.code = "PRIVATE_DIR_UNSAFE";
  return err;
}

/**
 * Make sure `dir` is a real folder, owned by this user, mode 0700 and empty,
 * then return its path.
 *
 * - missing: created with mode 0700;
 * - wrong mode: set back to 0700;
 * - anything inside it: removed (nothing in this folder is ours to keep);
 * - a link, not a folder, or owned by someone else: refused.
 */
function ensurePrivateDir(dir) {
  const target = path.resolve(dir);
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: PRIVATE_MODE });
    fs.mkdirSync(target, { mode: PRIVATE_MODE });
    st = fs.lstatSync(target);
  }
  if (st.isSymbolicLink()) throw refuse(target, "it is a link");
  if (!st.isDirectory()) throw refuse(target, "it is not a folder");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw refuse(target, "it is owned by another user");
  }
  if ((st.mode & 0o777) !== PRIVATE_MODE) {
    fs.chmodSync(target, PRIVATE_MODE);
    if ((fs.lstatSync(target).mode & 0o777) !== PRIVATE_MODE) {
      throw refuse(target, "its mode could not be set to 0700");
    }
  }
  for (const name of fs.readdirSync(target)) {
    // rm does not follow links, so a planted link is removed, not its target.
    fs.rmSync(path.join(target, name), { recursive: true, force: true });
  }
  if (fs.readdirSync(target).length) throw refuse(target, "it could not be emptied");
  return target;
}

/** The folder the Claude model check runs from: <PRSNOOZE_HOME>/claude-probe. */
function claudeProbeDir(env = process.env) {
  return path.join(resolveDataHome(env), "claude-probe");
}

module.exports = { ensurePrivateDir, claudeProbeDir, resolveDataHome, PRIVATE_MODE };
