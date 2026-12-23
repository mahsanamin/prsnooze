"use strict";

function isFableModel(name) {
  return /\bfable\b/i.test(String(name || ""));
}

function relevantUsageWindows(windows, { fable = false } = {}) {
  return (Array.isArray(windows) ? windows : []).filter((window) => {
    if (fable) return true;
    const text = `${window?.id || ""} ${window?.label || ""}`;
    return !/fable/i.test(text);
  });
}

function tightestUsageWindow(windows, options) {
  return relevantUsageWindows(windows, options)
    .filter((window) => Number.isFinite(Number(window.leftPct)))
    .sort((a, b) => Number(a.leftPct) - Number(b.leftPct))[0] || null;
}

// The model alias a Claude review runs on when the model it would otherwise
// get is Fable. "off" (or "none", "false", "0") keeps the old behaviour: refuse.
function fableFallbackModel(value) {
  if (value == null || String(value).trim() === "") return "opus";
  const name = String(value).trim();
  return /^(off|none|false|0)$/i.test(name) ? null : name;
}

// Which model a Claude review will run on, and whether it may run at all.
//
// Fable can use up the host's plan quickly, so a review never runs on it. When
// the CLI's own default is Fable, the review is moved to the fallback model
// (passed with --model) instead of being refused. The fallback is read the same
// way as any model and must be confirmed not to be Fable, so this still fails
// closed. A CLAUDE_MODEL that names Fable is the owner's own setting and is
// refused, not quietly replaced.
//
// Returns { ok: true, reading, modelArg, fallbackFrom } or { ok: false, code, message }.
async function resolveClaudeReviewModel({ provider, fallback = "opus", force = false }) {
  const read = (model) => Promise.resolve(provider.getModel?.({ bin: provider.bin, model, force }))
    .catch(() => ({ ok: false, reason: "unavailable" }));
  const confirmed = (reading) => !!(reading?.ok && reading.name && !reading.stale);
  const unavailable = {
    ok: false,
    code: "MODEL_UNAVAILABLE",
    message: "Could not confirm the Claude model, so the configured model and usage guards refused this review.",
  };

  const configured = provider.model || null;
  const reading = await read(configured);
  if (!confirmed(reading)) return unavailable;
  if (!isFableModel(reading.name)) return { ok: true, reading, modelArg: configured, fallbackFrom: null };

  const blocked = (message) => ({ ok: false, code: "FABLE_MODEL_BLOCKED", message });
  if (configured) {
    return blocked(`CLAUDE_MODEL is set to ${configured}, which is Fable. Reviews do not run on Fable because it can consume the host's plan quickly. Set CLAUDE_MODEL to another model.`);
  }
  if (!fallback) {
    return blocked("Reviews are paused while Claude is using Fable because it can consume the host's plan quickly.");
  }
  const other = await read(fallback);
  if (!confirmed(other)) return unavailable;
  if (isFableModel(other.name)) {
    return blocked(`Claude's default model is Fable, and the fallback model "${fallback}" is Fable too, so this review was refused. Set CLAUDE_FABLE_FALLBACK_MODEL or CLAUDE_MODEL to another model.`);
  }
  return { ok: true, reading: other, modelArg: fallback, fallbackFrom: reading.name };
}

module.exports = {
  isFableModel,
  relevantUsageWindows,
  tightestUsageWindow,
  fableFallbackModel,
  resolveClaudeReviewModel,
};
