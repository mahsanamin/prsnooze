"use strict";

// The agent writes its review to a file and PR Snooze's code posts it. These
// pin what PR Snooze's code does with that file before anything reaches
// GitHub: the schema, the drop rules, the proof line and the approval call.

const test = require("node:test");
const assert = require("node:assert");
const {
  parseReviewFile,
  validateReview,
  decideReview,
  parseDiffLines,
  evidenceMatches,
  quoteInText,
} = require("../lib/review-output");

const RULES = [{ path: "AGENTS.md", text: "# Rules\n\n- **Never** log a token.\n- Keep the API   stable\n  for old clients.\n" }];

const DIFF = [
  "diff --git a/src/a.js b/src/a.js",
  "--- a/src/a.js",
  "+++ b/src/a.js",
  "@@ -10,3 +10,4 @@",
  " ctx10",
  "-old11",
  "+new11",
  "+new12",
  " ctx13",
  "diff --git a/gone.js b/gone.js",
  "--- a/gone.js",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-x",
  "-y",
].join("\n");

const lineCount = (p) => ({ "src/a.js": 40, "README.md": 5 }[p] ?? null);

function file(over = {}) {
  return JSON.stringify({
    verb: "comment",
    body: "## Findings\n\n### 🟠 Major\n- `src/a.js:11` — token is logged. **Fix:** drop it.\n",
    comments: [],
    findings: [{ severity: "major", path: "src/a.js", line: 11, text: "`src/a.js:11` — token is logged." }],
    rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "followed" }],
    verifiedBy: [],
    ...over,
  });
}

function check(over = {}, ctx = {}) {
  const parsed = parseReviewFile(file(over));
  assert.ok(parsed.ok, JSON.stringify(parsed.errors));
  return validateReview(parsed.review, {
    lineCount,
    diff: parseDiffLines(DIFF),
    ruleFiles: RULES,
    toolCommands: [],
    ...ctx,
  });
}

// ── schema ────────────────────────────────────────────────────────────────

test("a missing file is rejected, so nothing is posted", () => {
  const r = parseReviewFile(null);
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /did not write/);
});

test("non-JSON and non-object files are rejected", () => {
  assert.equal(parseReviewFile("not json").ok, false);
  assert.equal(parseReviewFile("[1,2]").ok, false);
  assert.equal(parseReviewFile('"x"').ok, false);
});

test("the verb must be approve, comment or none", () => {
  assert.equal(parseReviewFile(file({ verb: "request_changes" })).ok, false);
  assert.equal(parseReviewFile(file({ verb: "none", body: "" })).ok, true);
});

test("a body is required when the verb asks to post", () => {
  const r = parseReviewFile(file({ body: "  " }));
  assert.equal(r.ok, false);
  assert.match(r.errors.join(" "), /body/);
});

test("paths that climb out of the repo or are absolute are rejected", () => {
  for (const p of ["../etc/passwd", "/etc/passwd", "a//b", "a\\b"]) {
    const r = parseReviewFile(file({ comments: [{ path: p, line: 1, body: "x" }] }));
    assert.equal(r.ok, false, p);
  }
});

test("inline comments need a positive line and a start_line below it", () => {
  assert.equal(parseReviewFile(file({ comments: [{ path: "a", line: 0, body: "x" }] })).ok, false);
  assert.equal(parseReviewFile(file({ comments: [{ path: "a", line: 3, start_line: 3, body: "x" }] })).ok, false);
  assert.equal(parseReviewFile(file({ comments: [{ path: "a", line: 3, side: "middle", body: "x" }] })).ok, false);
  const ok = parseReviewFile(file({ comments: [{ path: "a", line: 3, start_line: 1, body: "x" }] }));
  assert.equal(ok.ok, true);
  assert.equal(ok.review.comments[0].side, "RIGHT");
});

test("findings need a known severity and their body line", () => {
  assert.equal(parseReviewFile(file({ findings: [{ severity: "blocker", path: "a", line: 1, text: "x" }] })).ok, false);
  assert.equal(parseReviewFile(file({ findings: [{ severity: "major", path: "a", line: 1 }] })).ok, false);
});

test("rule answers need a known status", () => {
  assert.equal(parseReviewFile(file({ rules: [{ file: "AGENTS.md", quote: "x", status: "maybe" }] })).ok, false);
});

test("an oversized file is rejected", () => {
  assert.equal(parseReviewFile("x".repeat(600 * 1024)).ok, false);
});

test("extra top-level keys do not reject the file", () => {
  const r = parseReviewFile(JSON.stringify({ verb: "none", score: 5 }));
  assert.equal(r.ok, true);
});

// ── drops ─────────────────────────────────────────────────────────────────

test("a finding on a file that is not at the reviewed commit is dropped and taken out of the body", () => {
  const v = check({
    body: "- `nope.js:3` — invented. **Fix:** x\n- `src/a.js:11` — real. **Fix:** y",
    findings: [
      { severity: "critical", path: "nope.js", line: 3, text: "`nope.js:3` — invented." },
      { severity: "major", path: "src/a.js", line: 11, text: "`src/a.js:11` — real." },
    ],
  });
  assert.equal(v.review.findings.length, 1);
  assert.equal(v.drops.length, 1);
  assert.match(v.drops[0].reason, /does not exist/);
  assert.doesNotMatch(v.review.body, /invented/);
  assert.match(v.review.body, /real/);
});

test("a finding whose line is past the end of the file is dropped", () => {
  const v = check({ findings: [{ severity: "major", path: "src/a.js", line: 41, text: "`src/a.js:11` — token is logged." }] });
  assert.equal(v.review.findings.length, 0);
  assert.match(v.drops[0].reason, /outside `src\/a.js` \(40 lines/);
  assert.doesNotMatch(v.review.body, /token is logged/);
});

test("a finding whose end_line is past the end of the file is dropped", () => {
  const v = check({ findings: [{ severity: "major", path: "src/a.js", line: 39, end_line: 45, text: "x" }] });
  assert.equal(v.drops.length, 1);
});

test("a finding quoting a rule the base file does not contain is dropped", () => {
  const v = check({
    findings: [{ severity: "major", path: "src/a.js", line: 11, text: "`src/a.js:11` — token is logged.", rule: { file: "AGENTS.md", quote: "Always use tabs." } }],
  });
  assert.equal(v.review.findings.length, 0);
  assert.match(v.drops[0].reason, /not in `AGENTS.md` on the base/);
});

test("a finding quoting a file that was not given as a rule file is dropped", () => {
  const v = check({
    findings: [{ severity: "major", path: "src/a.js", line: 11, text: "x", rule: { file: "STYLE.md", quote: "Never log a token." } }],
  });
  assert.match(v.drops[0].reason, /not one of the base rule files/);
});

test("rule quotes match through markdown emphasis and whitespace", () => {
  assert.ok(quoteInText("Never log a token.", RULES[0].text));
  assert.ok(quoteInText("Keep the API stable for old clients.", RULES[0].text));
  assert.ok(!quoteInText("Never log a password.", RULES[0].text));
  assert.ok(!quoteInText("   ", RULES[0].text));
});

test("an emptied severity heading is removed with its last finding", () => {
  const v = check({
    body: "## Findings\n\n### 🔴 Critical\n- `nope.js:1` — invented. **Fix:** x\n\n### 🟠 Major\n- `src/a.js:11` — real. **Fix:** y",
    findings: [
      { severity: "critical", path: "nope.js", line: 1, text: "`nope.js:1` — invented." },
      { severity: "major", path: "src/a.js", line: 11, text: "`src/a.js:11` — real." },
    ],
  });
  assert.doesNotMatch(v.review.body, /Critical/);
  assert.match(v.review.body, /### 🟠 Major/);
});

test("an inline comment on a line outside the diff moves into the body", () => {
  const v = check({ comments: [{ path: "src/a.js", line: 30, body: "far away" }, { path: "src/a.js", line: 12, body: "in diff" }] });
  assert.deepEqual(v.review.comments.map((c) => c.line), [12]);
  assert.equal(v.moved.length, 1);
  assert.match(v.review.body, /On lines outside this PR's diff/);
  assert.match(v.review.body, /`src\/a.js:30` — far away/);
  assert.equal(v.drops.length, 0, "moved, not dropped");
});

test("a multi-line comment whose start is outside the diff moves into the body", () => {
  const v = check({ comments: [{ path: "src/a.js", line: 12, start_line: 2, body: "range" }] });
  assert.equal(v.review.comments.length, 0);
  assert.match(v.review.body, /`src\/a.js:2-12` — range/);
});

test("LEFT-side comments are checked against removed lines, including deleted files", () => {
  const v = check({ comments: [{ path: "src/a.js", line: 11, side: "LEFT", body: "old" }, { path: "gone.js", line: 2, side: "LEFT", body: "deleted" }] });
  assert.equal(v.review.comments.length, 2);
});

test("an inline comment on a file that does not exist is dropped", () => {
  const v = check({ comments: [{ path: "ghost.js", line: 1, body: "x" }] });
  assert.equal(v.review.comments.length, 0);
  assert.equal(v.drops[0].kind, "comment");
});

test("without a readable diff every inline comment moves into the body", () => {
  const v = check({ comments: [{ path: "src/a.js", line: 12, body: "x" }] }, { diff: null });
  assert.equal(v.review.comments.length, 0);
  assert.equal(v.moved.length, 1);
  assert.ok(v.limited.length);
});

// ── proof line ────────────────────────────────────────────────────────────

test("a proof line is kept when the command really ran in this session", () => {
  const v = check(
    { findings: [{ severity: "major", path: "src/a.js", line: 11, text: "`src/a.js:11` — token is logged.", proof: "npm test -- auth" }] },
    { toolCommands: ["cd x && npm test -- auth 2>&1 | tail"] },
  );
  assert.match(v.review.body, /token is logged\. \*\*Fix:\*\* drop it\.\n  Reproduced with: `npm test -- auth`/);
  assert.equal(v.proofs[0].kept, true);
});

test("a proof line is removed when the command never ran, and the reason is kept", () => {
  const v = check(
    { findings: [{ severity: "major", path: "src/a.js", line: 11, text: "`src/a.js:11` — token is logged.", proof: "npm test -- auth" }] },
    { toolCommands: ["npm run lint"] },
  );
  assert.doesNotMatch(v.review.body, /Reproduced with/);
  assert.equal(v.proofs[0].kept, false);
  assert.match(v.proofs[0].reason, /does not appear/);
});

test("a command that only reads files is not kept as proof, even though it ran", () => {
  for (const proof of ["git show HEAD:auth.js | nl -ba", "cat src/a.js", "grep -n token src/a.js && wc -l src/a.js"]) {
    const v = check(
      { findings: [{ severity: "major", path: "src/a.js", line: 11, text: "`src/a.js:11` — token is logged.", proof }] },
      { toolCommands: [proof] },
    );
    assert.doesNotMatch(v.review.body, /Reproduced with/, proof);
    assert.match(v.proofs[0].reason, /only reads files/);
  }
});

test("a proof line the agent typed into the body itself is removed", () => {
  const v = check({ body: "- `src/a.js:11` — token is logged. **Fix:** x\n  Reproduced with: `rm -rf /`" });
  assert.doesNotMatch(v.review.body, /Reproduced with/);
});

test("findings without proof look exactly as written", () => {
  const body = "## Findings\n\n### 🟠 Major\n- `src/a.js:11` — token is logged. **Fix:** drop it.";
  const v = check({ body });
  assert.equal(v.review.body, body);
});

// ── rules ────────────────────────────────────────────────────────────────

test("rule answers with a quote not in the base file are dropped and leave the file unanswered", () => {
  const v = check({ rules: [{ file: "AGENTS.md", quote: "Made-up rule.", status: "followed" }] });
  assert.equal(v.ruleAnswers.length, 0);
  assert.deepEqual(v.unansweredRuleFiles, ["AGENTS.md"]);
  assert.equal(v.drops[0].kind, "rule_answer");
});

test("broken rules are counted", () => {
  const v = check({ rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "broken" }] });
  assert.equal(v.brokenRules.length, 1);
});

// ── approval ─────────────────────────────────────────────────────────────

function approveReview(over = {}) {
  return {
    verb: "approve",
    body: "**Change:** x\n**Checked:** y\n**Verified by:** test\n**Risk:** low",
    findings: [],
    rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "followed" }],
    verifiedBy: ["test"],
    ...over,
  };
}

function decide(over = {}, opts = {}) {
  const v = check(approveReview(over), opts.ctx || {});
  return decideReview({
    validated: v,
    requestedVerb: over.verb || "approve",
    autoApprove: true,
    ciPassed: ["test"],
    toolCommands: [],
    ...opts.decide,
  });
}

test("an approval with everything in order is posted as an approval", () => {
  const d = decide();
  assert.deepEqual(d, { post: true, verb: "approve", reasons: [] });
});

test("approval is downgraded when auto-approve is off for the run", () => {
  const d = decide({}, { decide: { autoApprove: false, withheld: "CI failed" } });
  assert.equal(d.verb, "comment");
  assert.match(d.reasons.join(), /approval is off for this run: CI failed/);
});

test("approval is downgraded while a critical or major finding stands", () => {
  const d = decide({
    body: "- `src/a.js:11` — bad. **Fix:** x",
    findings: [{ severity: "major", path: "src/a.js", line: 11, text: "`src/a.js:11` — bad." }],
  });
  assert.equal(d.verb, "comment");
  assert.match(d.reasons.join(), /critical\/major/);
});

test("a dropped critical finding does not block approval", () => {
  const d = decide({
    body: "ok\n- `ghost.js:1` — invented. **Fix:** x",
    findings: [{ severity: "critical", path: "ghost.js", line: 1, text: "`ghost.js:1` — invented." }],
  });
  assert.equal(d.verb, "approve");
});

test("approval is downgraded when a project rule is broken", () => {
  const d = decide({ rules: [{ file: "AGENTS.md", quote: "Never log a token.", status: "broken" }] });
  assert.equal(d.verb, "comment");
  assert.match(d.reasons.join(), /broken/);
});

test("approval is downgraded when a rule file is left unanswered", () => {
  const d = decide({ rules: [] });
  assert.equal(d.verb, "comment");
  assert.match(d.reasons.join(), /no verified answer for the project rules in AGENTS.md/);
});

test("approval is downgraded when verified-by is empty", () => {
  const d = decide({ verifiedBy: [] });
  assert.equal(d.verb, "comment");
  assert.match(d.reasons.join(), /verified-by is empty/);
});

test("approval is downgraded when verified-by names nothing that ran", () => {
  const d = decide({ verifiedBy: ["the author's benchmark"] });
  assert.equal(d.verb, "comment");
  assert.match(d.reasons.join(), /names no passing CI check and no command/);
});

test("a command the agent ran counts as verification", () => {
  const d = decide({ verifiedBy: ["npm test (42 passed)"] }, { decide: { ciPassed: [], toolCommands: ["npm test"] } });
  assert.equal(d.verb, "approve");
});

test("evidence matching is not fooled by an empty or trivial command", () => {
  assert.equal(evidenceMatches("", { ciPassed: ["test"] }), false);
  assert.equal(evidenceMatches("my reading of the code", { toolCommands: ["ls", ""] }), false);
});

test("a comment is never upgraded to an approval", () => {
  const d = decide({ verb: "comment" });
  assert.equal(d.verb, "comment");
});

test("verb none posts nothing", () => {
  const d = decide({ verb: "none", body: "" });
  assert.equal(d.post, false);
});

test("a comment review whose every finding was dropped posts nothing", () => {
  const v = check({ findings: [{ severity: "major", path: "ghost.js", line: 1, text: "`src/a.js:11` — token is logged." }] });
  const d = decideReview({ validated: v, requestedVerb: "comment", autoApprove: true, hadItems: true });
  assert.equal(d.post, false);
  assert.match(d.reasons[0], /dropped/);
});

test("a follow-up comment with no findings is still posted", () => {
  const v = check({ body: "Everything raised earlier is ADDRESSED.", findings: [] });
  const d = decideReview({ validated: v, requestedVerb: "comment", autoApprove: true, hadItems: false });
  assert.deepEqual(d, { post: true, verb: "comment", reasons: [] });
});
