"use strict";

const test = require("node:test");
const assert = require("node:assert");
const {
  isFableModel,
  relevantUsageWindows,
  tightestUsageWindow,
  fableFallbackModel,
  resolveClaudeReviewModel,
} = require("../lib/admission-policy");

test("Fable is detected as a model name, not inferred from unrelated text", () => {
  assert.equal(isFableModel("Claude Fable"), true);
  assert.equal(isFableModel("fable (1M context)"), true);
  assert.equal(isFableModel("Sonnet 5"), false);
});

test("normal reviews ignore the separate Fable quota window", () => {
  const windows = [
    { id: "session", label: "Session", leftPct: 30 },
    { id: "week-all-models", label: "Week (all models)", leftPct: 18 },
    { id: "week-fable", label: "Week (Fable)", leftPct: 2 },
  ];
  assert.deepEqual(relevantUsageWindows(windows).map((window) => window.id), ["session", "week-all-models"]);
  assert.equal(tightestUsageWindow(windows).id, "week-all-models");
  assert.deepEqual(relevantUsageWindows(windows, { fable: true }).map((window) => window.id), [
    "session",
    "week-all-models",
    "week-fable",
  ]);
  assert.equal(tightestUsageWindow(windows, { fable: true }).id, "week-fable");
});

// --- a Fable default moves the review to another model -----------------------

// A provider whose /model answer depends on the --model it was asked with.
function fakeProvider(answers, { model = null } = {}) {
  const asked = [];
  return {
    asked,
    bin: "claude",
    model,
    getModel: async ({ model: m, force }) => {
      asked.push({ model: m, force });
      const answer = answers[m || ""];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}
const reading = (name, extra = {}) => ({ ok: true, name, stale: false, ...extra });

test("the fallback model defaults to opus and can be turned off", () => {
  assert.equal(fableFallbackModel(undefined), "opus");
  assert.equal(fableFallbackModel("  "), "opus");
  assert.equal(fableFallbackModel("sonnet"), "sonnet");
  for (const off of ["off", "none", "false", "0", "OFF"]) assert.equal(fableFallbackModel(off), null);
});

test("a model that is not Fable is used as it is", async () => {
  const provider = fakeProvider({ "": reading("Sonnet 5") });
  const out = await resolveClaudeReviewModel({ provider, force: true });
  assert.equal(out.ok, true);
  assert.equal(out.modelArg, null);
  assert.equal(out.fallbackFrom, null);
  assert.deepEqual(provider.asked, [{ model: null, force: true }]);
});

test("a Fable default moves the review to the fallback model", async () => {
  const provider = fakeProvider({ "": reading("Fable 5.2"), opus: reading("Opus 5.6") });
  const out = await resolveClaudeReviewModel({ provider, fallback: "opus", force: true });
  assert.equal(out.ok, true);
  assert.equal(out.modelArg, "opus");
  assert.equal(out.fallbackFrom, "Fable 5.2");
  assert.equal(out.reading.name, "Opus 5.6");
  assert.deepEqual(provider.asked.map((a) => a.model), [null, "opus"]);
});

test("a Fable default is refused when the fallback is off, is Fable too, or cannot be confirmed", async () => {
  let out = await resolveClaudeReviewModel({ provider: fakeProvider({ "": reading("Fable 5.2") }), fallback: null });
  assert.equal(out.code, "FABLE_MODEL_BLOCKED");

  out = await resolveClaudeReviewModel({
    provider: fakeProvider({ "": reading("Fable 5.2"), opus: reading("Fable 5.2") }),
    fallback: "opus",
  });
  assert.equal(out.code, "FABLE_MODEL_BLOCKED");

  for (const bad of [{ ok: false, reason: "unavailable" }, reading("Opus 5.6", { stale: true }), new Error("boom")]) {
    out = await resolveClaudeReviewModel({
      provider: fakeProvider({ "": reading("Fable 5.2"), opus: bad }),
      fallback: "opus",
    });
    assert.equal(out.ok, false);
    assert.equal(out.code, "MODEL_UNAVAILABLE");
  }
});

test("a CLAUDE_MODEL that names Fable is refused, not replaced", async () => {
  const provider = fakeProvider({ fable: reading("Fable 5.2"), opus: reading("Opus 5.6") }, { model: "fable" });
  const out = await resolveClaudeReviewModel({ provider, fallback: "opus" });
  assert.equal(out.code, "FABLE_MODEL_BLOCKED");
  assert.match(out.message, /CLAUDE_MODEL/);
  assert.deepEqual(provider.asked.map((a) => a.model), ["fable"]);
});

test("a model that cannot be confirmed still refuses the review", async () => {
  for (const bad of [{ ok: false }, reading("Sonnet 5", { stale: true }), reading("")]) {
    const out = await resolveClaudeReviewModel({ provider: fakeProvider({ "": bad }) });
    assert.equal(out.code, "MODEL_UNAVAILABLE");
  }
});

test("the model a review was moved to is the one the CLI is launched with", async () => {
  const { EventEmitter } = require("node:events");
  const { runProviderProcess, recordReviewSetup } = require("../lib/review-job");
  const launched = [];
  const provider = {
    id: "claude",
    label: "Claude",
    bin: "true",
    model: null,
    run(options) {
      launched.push(options.model);
      const ee = new EventEmitter();
      ee.pid = null;
      ee.kill = () => {};
      setImmediate(() => ee.emit("exit", { code: 0, signal: null, stderrTail: "" }));
      return ee;
    },
  };
  const helpers = { emit: () => {} };
  const run = (job) => runProviderProcess({ provider, job, helpers, options: {}, log: () => {} }).catch(() => {});
  await run({ modelOverride: "opus" });
  await run({});
  assert.deepEqual(launched, ["opus", null]);

  const job = { modelOverride: "opus" };
  await recordReviewSetup(job, helpers, { provider, skill: null });
  assert.equal(job.reviewSetup.modelRequested, "opus");
});
