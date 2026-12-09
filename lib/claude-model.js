"use strict";

// Which Claude model the reviews actually run on.
//
// A review passes `--model` only when prsnooze's own config names one
// (CLAUDE_MODEL). Otherwise it gets the CLI's built-in default: reviews no
// longer read the host's user settings, so a personal default model does not
// apply to them. That was invisible from the page, and it matters —
// the same PR reviewed on Haiku and on Opus comes back with very different
// reviews, and when the host changes their default the page should say so
// rather than leave the team guessing which one read their diff.
//
// Like the plan meter, there's no API for this: the CLI answers `/model`
// locally in print mode ("Current model: Opus 5 (1M context) (default)"), so
// asking costs no tokens — only CLI boot time. Hence the same shape as
// lib/claude-usage.js: cached, one shared spawn for concurrent callers. The TTL
// is far longer because a default model changes about as often as someone
// edits their settings, not once a review.

const { runPrint, CLI_TIMEOUT_MS } = require("./claude-cli");
const { CLAUDE_ISOLATION_ARGS, claudeReviewEnv } = require("./claude-runner");
const { ensurePrivateDir, claudeProbeDir } = require("./private-dir");

const TTL_MS = 10 * 60_000;   // the default barely moves; don't re-spawn for it
// A failed refresh shouldn't blank out a name we already know — the model the
// host picked last week is still the best answer available, so keep serving it
// (flagged stale) rather than falling back to "unknown".
const STALE_MS = 6 * 60 * 60_000;

// "Current model: Opus 5 (1M context) (default)"
const MODEL_RE = /^\s*Current model:\s*(.+?)\s*$/im;
// The CLI marks a model it wasn't explicitly asked for as "(default)". Worth
// keeping as a flag — "this is just what the CLI came with" reads differently
// from "the host chose this" — but not worth carrying in the name.
const DEFAULT_SUFFIX_RE = /\s*\(default\)\s*$/i;

// Keyed by the configured model ("" for none): a reading taken with one
// `--model` says nothing about another.
const caches = new Map();     // model -> { at, data }, last reading, good or bad
const inflights = new Map();  // model -> one spawn, however many callers wait on it

/**
 * Pull the model name out of the CLI's `/model` output.
 *
 * Only the name crosses the wire. The same output also lists every model alias
 * the host's account can reach, which says more about their plan than the page
 * needs to tell a room full of teammates.
 */
function parseModel(text) {
  const m = String(text || "").match(MODEL_RE);
  if (!m) return { ok: false, reason: "unknown" };
  // Newer CLIs wrap the name in backticks: "Current model: `Opus 5.5`".
  const raw = m[1].trim().replace(/^`+|`+$/g, "").trim();
  const isDefault = DEFAULT_SUFFIX_RE.test(raw);
  const name = raw.replace(DEFAULT_SUFFIX_RE, "").trim();
  if (!name) return { ok: false, reason: "unknown" };
  return { ok: true, name, isDefault };
}

/**
 * Latest model reading, cached. Never rejects — a failure is a payload with
 * ok:false, because "we couldn't ask" is something the page has to render too.
 */
//
// The question is asked with the same launch flags a review uses (and the same
// `--model`, when one is configured), so the answer is the model a review would
// actually get, and the Fable guard checks that model rather than the host's
// personal default. It runs from a private, empty folder under PRSNOOZE_HOME
// (lib/private-dir.js). Not the home directory, where "project" settings would
// be the user's own ~/.claude/settings.json. Not the shared temp directory,
// where another local user could plant project settings or hooks that the
// isolation flags still load. If that folder cannot be confirmed safe, the
// model is reported unavailable, so the Fable guard still fails closed.
async function getModel({
  claudeBin = "claude",
  model = null,
  ttlMs = TTL_MS,
  force = false,
  run = runPrint,
  probeDir = null,
} = {}) {
  const key = model || "";
  const now = Date.now();
  const cached = caches.get(key);
  if (!force && cached && now - cached.at < ttlMs) {
    return { ...cached.data, fetchedAt: cached.at, stale: false };
  }
  if (inflights.has(key)) return inflights.get(key);
  const pending = (async () => {
    try {
      const cwd = ensurePrivateDir(probeDir || claudeProbeDir());
      const text = await run(claudeBin, "/model", {
        timeoutMs: CLI_TIMEOUT_MS,
        args: [...CLAUDE_ISOLATION_ARGS, ...(model ? ["--model", model] : [])],
        env: claudeReviewEnv(),
        cwd,
      });
      const parsed = parseModel(text);
      const at = Date.now();
      caches.set(key, { at, data: parsed });
      return { ...parsed, fetchedAt: at, stale: false };
    } catch (err) {
      const last = caches.get(key);
      if (last?.data?.ok && Date.now() - last.at < STALE_MS) {
        return { ...last.data, fetchedAt: last.at, stale: true };
      }
      const data = { ok: false, reason: "unavailable", detail: err.message };
      const at = Date.now();
      caches.set(key, { at, data });
      return { ...data, fetchedAt: at, stale: false };
    } finally {
      inflights.delete(key);
    }
  })();
  inflights.set(key, pending);
  return pending;
}

/** Tests only: forget the cached reading. */
function resetModelCache() {
  caches.clear();
  inflights.clear();
}

module.exports = { getModel, parseModel, resetModelCache, MODEL_TTL_MS: TTL_MS };
