"use strict";

// The review the agent writes, and what PR Snooze's code does with it before
// anything reaches GitHub.
//
// The agent no longer posts. It writes the review it would have posted to a
// JSON file; PR Snooze's code reads that file as untrusted input, drops what
// does not hold up against the reviewed commit, decides approve-vs-comment
// itself, and posts one review with the host's `gh`. Everything in this file
// is pure so each rule is pinned by a test. The git and gh I/O lives in
// lib/review-file-io.js and lib/post-review.js.

const VERBS = new Set(["approve", "comment", "none"]);
const SEVERITIES = new Set(["critical", "major", "minor", "nit"]);
const RULE_STATUSES = new Set(["broken", "followed", "not_relevant"]);
const SIDES = new Set(["LEFT", "RIGHT"]);

const LIMITS = Object.freeze({
  fileBytes: 512 * 1024,
  body: 60_000,
  commentBody: 10_000,
  comments: 50,
  findings: 100,
  rules: 200,
  verifiedBy: 20,
  text: 2_000,
  proof: 300,
  quote: 2_000,
});

const PROOF_PREFIX = "Reproduced with:";
// One letter of a rule file is not an answer to its rules.
const MIN_RULE_QUOTE = 12;

// ── Schema ──────────────────────────────────────────────────────────────────

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function str(v, max) {
  return typeof v === "string" && v.length <= max;
}

function posInt(v) {
  return Number.isInteger(v) && v >= 1;
}

function safePath(p) {
  if (typeof p !== "string" || !p.trim() || p.length > 1024) return false;
  if (p.startsWith("/") || p.includes("\0") || p.includes("\\")) return false;
  return !p.split("/").some((seg) => seg === ".." || seg === "");
}

/**
 * Parse and schema-check the review file. Never throws.
 * Returns { ok: true, review } or { ok: false, errors: [string] }.
 * Any schema error rejects the whole file: a half-valid review is not posted.
 */
function parseReviewFile(raw) {
  if (raw == null) return { ok: false, errors: ["the agent did not write the review file"] };
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
  if (Buffer.byteLength(text, "utf8") > LIMITS.fileBytes) {
    return { ok: false, errors: [`review file is larger than ${LIMITS.fileBytes} bytes`] };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { ok: false, errors: [`review file is not valid JSON: ${e.message}`] };
  }
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isObj(data)) return { ok: false, errors: ["review file must be a JSON object"] };

  const verb = typeof data.verb === "string" ? data.verb.toLowerCase() : data.verb;
  if (!VERBS.has(verb)) err("`verb` must be approve, comment or none");

  const body = data.body == null ? "" : data.body;
  if (!str(body, LIMITS.body)) err(`\`body\` must be a string of at most ${LIMITS.body} characters`);
  if (verb !== "none" && typeof body === "string" && !body.trim()) err("`body` is empty but `verb` asks to post");

  const list = (key, max) => {
    const v = data[key] == null ? [] : data[key];
    if (!Array.isArray(v)) {
      err(`\`${key}\` must be an array`);
      return [];
    }
    if (v.length > max) err(`\`${key}\` has more than ${max} entries`);
    return v;
  };

  const comments = list("comments", LIMITS.comments).map((c, i) => {
    const where = `comments[${i}]`;
    if (!isObj(c)) return err(`${where} must be an object`), null;
    if (!safePath(c.path)) err(`${where}.path must be a relative file path`);
    if (!posInt(c.line)) err(`${where}.line must be a positive integer`);
    const side = c.side == null ? "RIGHT" : String(c.side).toUpperCase();
    if (!SIDES.has(side)) err(`${where}.side must be LEFT or RIGHT`);
    if (c.start_line != null && (!posInt(c.start_line) || !(c.start_line < c.line))) {
      err(`${where}.start_line must be a positive integer below line`);
    }
    if (!str(c.body, LIMITS.commentBody) || !c.body.trim()) err(`${where}.body must be non-empty text`);
    return {
      path: c.path,
      line: c.line,
      side,
      ...(c.start_line != null ? { start_line: c.start_line } : {}),
      body: c.body,
    };
  });

  const findings = list("findings", LIMITS.findings).map((f, i) => {
    const where = `findings[${i}]`;
    if (!isObj(f)) return err(`${where} must be an object`), null;
    const severity = typeof f.severity === "string" ? f.severity.toLowerCase() : f.severity;
    if (!SEVERITIES.has(severity)) err(`${where}.severity must be critical, major, minor or nit`);
    if (!safePath(f.path)) err(`${where}.path must be a relative file path`);
    if (!posInt(f.line)) err(`${where}.line must be a positive integer`);
    if (f.end_line != null && (!posInt(f.end_line) || f.end_line < f.line)) err(`${where}.end_line must be >= line`);
    if (!str(f.text, LIMITS.text) || !f.text.trim()) err(`${where}.text must be the finding's line from the body`);
    let rule = null;
    if (f.rule != null) {
      if (!isObj(f.rule) || !safePath(f.rule.file) || !str(f.rule.quote, LIMITS.quote) || !f.rule.quote.trim()) {
        err(`${where}.rule must be { file, quote }`);
      } else rule = { file: f.rule.file, quote: f.rule.quote };
    }
    if (f.proof != null && (!str(f.proof, LIMITS.proof) || !f.proof.trim())) err(`${where}.proof must be a short command`);
    return {
      severity,
      path: f.path,
      line: f.line,
      ...(f.end_line != null ? { end_line: f.end_line } : {}),
      text: f.text,
      ...(rule ? { rule } : {}),
      ...(typeof f.proof === "string" && f.proof.trim() ? { proof: f.proof.trim() } : {}),
    };
  });

  const rules = list("rules", LIMITS.rules).map((r, i) => {
    const where = `rules[${i}]`;
    if (!isObj(r)) return err(`${where} must be an object`), null;
    if (!safePath(r.file)) err(`${where}.file must be a relative file path`);
    if (!str(r.quote, LIMITS.quote) || !r.quote.trim()) err(`${where}.quote must be the rule's exact text`);
    const status = typeof r.status === "string" ? r.status.toLowerCase() : r.status;
    if (!RULE_STATUSES.has(status)) err(`${where}.status must be broken, followed or not_relevant`);
    if (r.note != null && !str(r.note, LIMITS.text)) err(`${where}.note must be short text`);
    return { file: r.file, quote: r.quote, status, ...(typeof r.note === "string" ? { note: r.note } : {}) };
  });

  const verifiedBy = list("verifiedBy", LIMITS.verifiedBy);
  verifiedBy.forEach((v, i) => {
    if (!str(v, LIMITS.text) || !v.trim()) err(`verifiedBy[${i}] must be non-empty text`);
  });

  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  return {
    ok: true,
    review: { verb, body, comments, findings, rules, verifiedBy: verifiedBy.map((v) => v.trim()) },
  };
}

// ── Matching helpers ────────────────────────────────────────────────────────

function normWs(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

// Markdown decoration an agent adds when it quotes a rule: list markers,
// emphasis and code ticks. Stripped from both sides so `**Never** do X` in the
// file matches "Never do X" in the quote. Whitespace is normalised too.
function normRule(s) {
  return normWs(String(s || "").replace(/[*_`>]/g, "").replace(/^\s*[-+]\s+/gm, ""));
}

function quoteInText(quote, text) {
  const q = normRule(quote);
  return !!q && normRule(text).includes(q);
}

// A command that only reads files shows nothing about behaviour, so it is not
// proof that a problem reproduces: "Reproduced with: `git show a.js`" would
// claim more than happened.
const READ_ONLY_COMMAND = /^(?:git\s+(?:show|diff|log|ls-files|ls-tree|blame|grep|status|rev-parse|merge-base|cat-file)|cat|nl|head|tail|less|more|ls|tree|stat|file|find|grep|rg|sed\s+-n|awk|wc|jq|gh\s+(?:pr\s+(?:view|diff|checks|list)|api|run\s+(?:view|list)))(?:\s|$)/;

// Commands that run but exercise nothing: `echo reproduced` or `true` would
// otherwise earn a proof line or back an approval.
const NO_OP_COMMAND = /^(?:echo|printf|true|false|:|pwd|cd|date|whoami|which|type|env|export|set|sleep|mkdir|touch|(?:node|npm|npx|python3?|ruby|go|java|cargo|git)\s+(?:-v|-V|--version|version))(?:\s|$)/;

function commandParts(command) {
  return String(command || "")
    .split(/\r?\n|\|\||&&|\||;/)
    .map((part) => normWs(part).replace(/^`+|`+$/g, ""))
    .filter(Boolean);
}

// The command itself, without what only wraps it: output redirection
// (`2>&1`, `> /dev/null`), a subshell's brackets, `sh -c '...'`, leading
// `VAR=value` words, and `env`, `time` or `timeout 300` in front.
function bare(part) {
  let s = normWs(String(part).replace(/\s\d*>>?&?\s*\S+/g, " "));
  for (let i = 0; i < 6; i++) {
    const next = s
      .replace(/^[({]\s*/, "")
      .replace(/\s*[)}]$/, "")
      .replace(/^(?:ba|z)?sh\s+-l?c\s+(['"])(.*)\1$/, "$2")
      .replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "")
      .replace(/^(?:env|time|nice|command|exec)\s+(?=\S)/, "")
      .replace(/^timeout\s+(?:-\S+\s+)*\d+[smhd]?\s+(?=\S)/, "");
    if (next === s) break;
    s = next;
  }
  return s;
}

function showsNothing(part) {
  const cmd = bare(part);
  return !cmd || READ_ONLY_COMMAND.test(cmd) || NO_OP_COMMAND.test(cmd);
}

function isReadOnlyCommand(command) {
  return commandParts(command).every(showsNothing);
}

/** Did this run actually execute `command`? Matched against recorded tool-use commands. */
function commandWasRun(command, toolCommands = []) {
  const want = normWs(command).replace(/^`+|`+$/g, "");
  if (want.length < 2) return false;
  // The whole command, or one whole step of a chained one. Never a piece of
  // text inside a command: `echo "npm test"` did not run npm test.
  // A step that ran with more arguments (`npm test -- --grep x`) still ran it.
  const wantParts = commandParts(want).map(bare).filter(Boolean);
  if (!wantParts.length) return false;
  const ranStep = (part, wanted) => part === wanted || part.startsWith(`${wanted} `);
  return toolCommands.some((c) => {
    if (normWs(c) === want) return true;
    const parts = commandParts(c).map(bare).filter(Boolean);
    if (wantParts.length === 1) return parts.some((p) => ranStep(p, wantParts[0]));
    // A chained command: its steps, in order, next to each other.
    for (let i = 0; i + wantParts.length <= parts.length; i++) {
      if (wantParts.every((w, j) => ranStep(parts[i + j], w))) return true;
    }
    return false;
  });
}

/**
 * Does one `verified-by` entry name a passing CI check or a command this run
 * executed? An entry such as "npm test (42 passed)" counts when a command run
 * in this session contains "npm test".
 */
function evidenceMatches(entry, { ciPassed = [], toolCommands = [] } = {}) {
  const e = normWs(entry).toLowerCase();
  if (!e) return false;
  for (const name of ciPassed) {
    const n = normWs(name).toLowerCase();
    if (n && (e === n || containsWhole(e, n))) return true;
  }
  // Reading the diff is not verification, so a command that only reads files
  // or does nothing cannot back an approval, the same as it cannot be proof.
  const ran = toolCommands.filter((c) => !isReadOnlyCommand(c));
  if (!isReadOnlyCommand(entry) && commandWasRun(entry, ran)) return true;
  // "npm test (42 passed)" counts when the run did `cd app && npm test`.
  for (const c of ran) {
    for (const part of commandParts(c)) {
      const cmd = bare(part).toLowerCase();
      if (cmd.length >= 4 && !showsNothing(part) && containsWhole(e, cmd)) return true;
    }
  }
  return false;
}

// `needle` inside `text` as whole words: a check named "test" matches
// "test (shard 1)", not "I read the tests".
function containsWhole(text, needle) {
  let from = 0;
  for (;;) {
    const i = text.indexOf(needle, from);
    if (i === -1) return false;
    const before = i === 0 ? "" : text[i - 1];
    const after = text[i + needle.length] || "";
    if (!/[a-z0-9_]/i.test(before) && !/[a-z0-9_]/i.test(after)) return true;
    from = i + 1;
  }
}

// ── Diff ────────────────────────────────────────────────────────────────────

/**
 * Lines GitHub accepts a review comment on, from a unified diff:
 * Map<path, { RIGHT: Set<line>, LEFT: Set<line> }>. Context lines count on
 * both sides, as they do on GitHub.
 */
function parseDiffLines(diffText) {
  const map = new Map();
  let current = null;
  let oldLine = 0;
  let newLine = 0;
  let minusPath = null;
  // File headers come before a file's first hunk. Inside a hunk, a removed
  // line of SQL such as "-- drop the index" also starts with "--- ".
  let inHunk = false;
  for (const line of String(diffText || "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = null;
      minusPath = null;
      inHunk = false;
      continue;
    }
    if (!inHunk && line.startsWith("--- ")) {
      minusPath = line.slice(4).replace(/^a\//, "").trim();
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      let p = line.slice(4).trim();
      p = p === "/dev/null" ? minusPath : p.replace(/^b\//, "");
      if (!map.has(p)) map.set(p, { RIGHT: new Set(), LEFT: new Set() });
      current = map.get(p);
      continue;
    }
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) {
      oldLine = Number(h[1]);
      newLine = Number(h[2]);
      inHunk = true;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("+")) current.RIGHT.add(newLine++);
    else if (line.startsWith("-")) current.LEFT.add(oldLine++);
    else if (line.startsWith(" ")) {
      current.RIGHT.add(newLine++);
      current.LEFT.add(oldLine++);
    }
  }
  return map;
}

function inDiff(diff, c) {
  const entry = diff.get(c.path);
  if (!entry) return false;
  const set = entry[c.side || "RIGHT"];
  if (!set.has(c.line)) return false;
  return c.start_line == null || set.has(c.start_line);
}

// ── Body editing ────────────────────────────────────────────────────────────

// Where `needle` sits in `line` without being cut out of a longer token:
// "a.js:1" must not match the line for "a.js:12".
function holdsText(line, needle) {
  const hay = normWs(line);
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i === -1) return false;
    const before = i === 0 ? "" : hay[i - 1];
    const after = hay[i + needle.length] || "";
    const startsWord = /[a-z0-9_]/i.test(needle[0]);
    const endsWord = /[a-z0-9_]/i.test(needle[needle.length - 1]);
    if (!(startsWord && /[a-z0-9_/.]/i.test(before)) && !(endsWord && /[a-z0-9_]/i.test(after))) return true;
    from = i + 1;
  }
}

function bodyNamesFile(body, filePath) {
  const p = String(filePath || "");
  const base = p.split("/").pop();
  return !!p && (body.includes(p) || (base.length >= 3 && holdsText(body.replace(/\n/g, " "), base)));
}

function removeTextFromBody(body, text, location = null, keep = []) {
  const lines = body.split("\n");
  const needle = normWs(text);
  let idx = lines.findIndex((l) => holdsText(l, needle));
  // The agent's `text` is not always one whole body line. The finding's own
  // path:line is, so a dropped finding is still taken out by where it points.
  // Never a line that belongs to a finding that passed: two findings can sit
  // on one line number.
  if (idx === -1 && location) {
    const kept = keep.map(normWs).filter(Boolean);
    idx = lines.findIndex((l) => holdsText(l, location) && !kept.some((k) => holdsText(l, k)));
  }
  if (idx === -1) return { body, removed: false };
  lines.splice(idx, 1);
  // Take any proof line that sat under it.
  while (idx < lines.length && isProofLine(lines[idx])) lines.splice(idx, 1);
  return { body: lines.join("\n"), removed: true };
}

// Any line that claims a reproduction, however it is decorated:
// "**Reproduced with:** x" and "- Reproduced with: x" count too.
function isProofLine(line) {
  return /^[\s>*_\-+`#]*reproduced with\s*[*_`]*\s*:/i.test(String(line));
}

function addProofLine(body, text, command) {
  const lines = body.split("\n");
  const needle = normWs(text);
  const idx = lines.findIndex((l) => holdsText(l, needle));
  if (idx === -1) return { body, added: false };
  const indent = (lines[idx].match(/^\s*/) || [""])[0] + "  ";
  const safe = command.replace(/`/g, "'");
  lines.splice(idx + 1, 0, `${indent}${PROOF_PREFIX} \`${safe}\``);
  return { body: lines.join("\n"), added: true };
}

// A heading left with nothing under it once its findings were dropped.
function dropEmptyHeadings(body) {
  const lines = body.split("\n");
  const isHeading = (l) => /^#{1,6}\s/.test(l.trim());
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (isHeading(lines[i])) {
      const level = lines[i].trim().match(/^#+/)[0].length;
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const next = lines[j];
      const nextLevel = next && isHeading(next) ? next.trim().match(/^#+/)[0].length : null;
      if (j >= lines.length || (nextLevel !== null && nextLevel <= level)) continue;
    }
    out.push(lines[i]);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function movedCommentsSection(moved) {
  if (!moved.length) return "";
  const items = moved.map((c) => {
    const range = c.start_line != null ? `${c.start_line}-${c.line}` : `${c.line}`;
    const text = c.body.trim().replace(/\n+/g, " ");
    return `- \`${c.path}:${range}\` — ${text}`;
  });
  return ["", "", "**On lines outside this PR's diff:**", ...items].join("\n");
}

// ── Validation ──────────────────────────────────────────────────────────────

/**
 * Check the parsed review against the reviewed commit and this run.
 *
 * ctx:
 *   lineCount(path) -> number | null   lines in `path` at the reviewed head, null if absent
 *   diff            -> Map from parseDiffLines, or null when it could not be read
 *   ruleFiles       -> [{ path, text }]  the base rule files that were in the prompt
 *   toolCommands    -> [string]         commands this run executed
 *
 * Returns { review, drops, moved, proofs, ruleAnswers, brokenRules, unansweredRuleFiles, limited }.
 * Nothing in `drops` is ever posted.
 */
function validateReview(review, ctx) {
  const { lineCount, diff = null, ruleFiles = [], toolCommands = [] } = ctx;
  const drops = [];
  const proofs = [];
  const limited = [];
  // Dropped findings whose line could not be found in the body. Posting would
  // put a finding PR Snooze could not verify on the PR, so nothing is posted.
  const stuck = [];
  const ruleTextByPath = new Map(ruleFiles.map((f) => [f.path, f.text]));
  const ruleText = (file) => (ruleTextByPath.has(file) ? ruleTextByPath.get(file) : null);

  const lineProblem = (p, line, end) => {
    const n = lineCount(p);
    if (n == null) return `\`${p}\` does not exist at the reviewed commit`;
    if (line > n || (end != null && end > n)) return `line ${end != null && end > n ? end : line} is outside \`${p}\` (${n} lines at the reviewed commit)`;
    return null;
  };

  // The agent may have typed its own proof lines. Only PR Snooze adds them, and
  // only for a command it saw run.
  let body = review.body
    .split("\n")
    .filter((l) => !isProofLine(l))
    .join("\n");

  const dropReason = (f) => {
    const reason = lineProblem(f.path, f.line, f.end_line);
    if (reason || !f.rule) return reason;
    const text = ruleText(f.rule.file);
    if (text == null) return `quotes a rule from \`${f.rule.file}\`, which was not one of the base rule files given to the agent`;
    if (!quoteInText(f.rule.quote, text)) return `quotes a rule that is not in \`${f.rule.file}\` on the base`;
    return null;
  };
  const judged = review.findings.map((f) => ({ f, reason: dropReason(f) }));
  const findings = judged.filter((j) => !j.reason).map((j) => ({ ...j.f }));
  const keptTexts = findings.map((f) => f.text);
  for (const { f, reason } of judged) {
    if (!reason) continue;
    const res = removeTextFromBody(body, f.text, `${f.path}:${f.line}`, keptTexts);
    body = res.body;
    drops.push({ kind: "finding", item: f, reason, removedFromBody: res.removed });
    // Only when the body still names the file is there something left that
    // could not be taken out. A finding that lived in an inline comment, with
    // a body that never mentions its file, has nothing to remove.
    if (!res.removed && bodyNamesFile(body, f.path)) stuck.push(f);
  }

  for (const f of findings) {
    if (!f.proof) continue;
    if (isReadOnlyCommand(f.proof)) {
      proofs.push({ finding: f.text, command: f.proof, kept: false, reason: "this command only reads files, so it reproduces nothing" });
      delete f.proof;
    } else if (commandWasRun(f.proof, toolCommands)) {
      const res = addProofLine(body, f.text, f.proof);
      body = res.body;
      proofs.push({ finding: f.text, command: f.proof, kept: res.added, reason: res.added ? null : "finding text not found in the body" });
    } else {
      proofs.push({ finding: f.text, command: f.proof, kept: false, reason: "this command does not appear in the run's recorded commands" });
      delete f.proof;
    }
  }

  const comments = [];
  const moved = [];
  for (const c of review.comments) {
    // A LEFT-side comment is on the old file, so its line is checked against the
    // diff only. A RIGHT-side one must exist at the reviewed commit.
    const reason = c.side === "LEFT"
      ? lineCount(c.path) == null && !(diff && diff.has(c.path)) ? `\`${c.path}\` is not in this PR` : null
      : lineProblem(c.path, c.line, null);
    if (reason) {
      drops.push({ kind: "comment", item: c, reason });
      continue;
    }
    if (!diff) {
      moved.push(c);
      continue;
    }
    if (!inDiff(diff, c)) {
      moved.push(c);
      continue;
    }
    comments.push(c);
  }
  if (!diff && review.comments.length) limited.push("the PR diff could not be read, so inline comments were moved into the body");

  const ruleAnswers = [];
  for (const r of review.rules) {
    const text = ruleText(r.file);
    let reason = null;
    if (text == null) reason = `\`${r.file}\` was not one of the base rule files given to the agent`;
    else if (normRule(r.quote).length < MIN_RULE_QUOTE) reason = `the quote is too short to name a rule (under ${MIN_RULE_QUOTE} characters)`;
    else if (!quoteInText(r.quote, text)) reason = `the quoted rule is not in \`${r.file}\` on the base`;
    if (reason) {
      drops.push({ kind: "rule_answer", item: r, reason });
      continue;
    }
    ruleAnswers.push({ ...r });
  }
  const answered = new Set(ruleAnswers.map((r) => r.file));
  const unansweredRuleFiles = ruleFiles.map((f) => f.path).filter((p) => !answered.has(p));
  const brokenRules = ruleAnswers.filter((r) => r.status === "broken");

  if (drops.length) body = dropEmptyHeadings(body);
  body = (body + movedCommentsSection(moved)).trim();

  return {
    review: { ...review, body, findings, comments },
    drops,
    moved,
    proofs,
    ruleAnswers,
    brokenRules,
    unansweredRuleFiles,
    limited,
    stuck,
  };
}

// ── Approval ────────────────────────────────────────────────────────────────

/**
 * Decide what PR Snooze posts. The agent's verb is a request; this decides.
 * Returns { post: boolean, verb: "approve"|"comment"|null, reasons: [string] }.
 */
function decideReview({ validated, requestedVerb, autoApprove, withheld = null, ciPassed = [], toolCommands = [], hadItems = false, bodySeverity = null }) {
  const reasons = [];
  const { review, brokenRules, unansweredRuleFiles, limited } = validated;

  if (requestedVerb === "none") return { post: false, verb: null, reasons: ["the agent found nothing new to post"] };

  if (validated.stuck?.length) {
    return {
      post: false,
      verb: null,
      blocked: true,
      reasons: [`${validated.stuck.length} finding(s) failed the checks and could not be taken out of the review body, so the review was not posted`],
    };
  }

  const surviving = review.findings.length + review.comments.length + validated.moved.length;
  if (requestedVerb !== "approve" && hadItems && surviving === 0) {
    return { post: false, verb: null, reasons: ["every finding and comment was dropped as unverifiable, so there is nothing left to post"] };
  }
  if (requestedVerb !== "approve") return { post: true, verb: "comment", reasons };

  if (!autoApprove) reasons.push(withheld ? `approval is off for this run: ${withheld}` : "auto-approve is off on this host");
  const serious = review.findings.filter((f) => f.severity === "critical" || f.severity === "major");
  if (serious.length) reasons.push(`${serious.length} critical/major finding(s) still stand`);
  // The findings list is what the agent chose to list. The body is what gets
  // posted, so a body that reads critical or major holds the approval too.
  else if (bodySeverity && bodySeverity.level !== "none") {
    reasons.push(`the review text reads ${bodySeverity.level}${bodySeverity.evidence ? ` ("${bodySeverity.evidence}")` : ""}`);
  }
  if (brokenRules.length) reasons.push(`${brokenRules.length} project rule(s) are broken`);
  if (unansweredRuleFiles.length) reasons.push(`no verified answer for the project rules in ${unansweredRuleFiles.join(", ")}`);
  if (limited.length) reasons.push(...limited);
  const evidence = review.verifiedBy || [];
  if (!evidence.length) reasons.push("verified-by is empty");
  else if (!evidence.some((e) => evidenceMatches(e, { ciPassed, toolCommands }))) {
    reasons.push("verified-by names no passing CI check and no command this run executed");
  }

  return reasons.length ? { post: true, verb: "comment", reasons } : { post: true, verb: "approve", reasons };
}

module.exports = {
  LIMITS,
  PROOF_PREFIX,
  parseReviewFile,
  validateReview,
  decideReview,
  parseDiffLines,
  evidenceMatches,
  commandWasRun,
  quoteInText,
  dropEmptyHeadings,
  isReadOnlyCommand,
};
