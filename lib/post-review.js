"use strict";

// PR Snooze's code posts the review. The agent wrote it to a file; this reads
// that file, checks it against the reviewed commit (lib/review-output.js), and
// posts ONE review with the host's `gh` on the exact commit that was reviewed.
// PR Snooze has no GitHub identity of its own: the post goes out under whoever
// `gh` is logged in as on this host, as the agent's post used to.

const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { parseReviewFile, validateReview, decideReview, parseDiffLines } = require("./review-output");
const { fetchOwnPostsSince, outcomeFromOwnPosts } = require("./github");

const execFileP = promisify(execFile);

/** Where the agent writes its review: next to the worktree, never inside it. */
function reviewFilePath(worktreesDir, jobId) {
  return path.resolve(worktreesDir, `${jobId}.review.json`);
}

async function clearReviewFile(file) {
  await fsp.rm(file, { force: true }).catch(() => {});
}

async function readReviewFile(file) {
  try {
    return await fsp.readFile(file, "utf8");
  } catch {
    return null;
  }
}

async function git(repoPath, args, opts = {}) {
  const { stdout } = await execFileP("git", ["-C", repoPath, ...args], { maxBuffer: 32 * 1024 * 1024, ...opts });
  return stdout;
}

async function commitExists(repoPath, sha) {
  if (!sha) return false;
  try {
    await git(repoPath, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function countLines(text) {
  if (!text) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/**
 * Line counts at the reviewed commit for every path the review mentions, and
 * the lines GitHub will take an inline comment on. Injectable for tests.
 */
async function loadHeadFacts({ repoPath, sha, baseRef, paths }) {
  const counts = new Map();
  if (!(await commitExists(repoPath, sha))) {
    return { available: false, lineCount: () => Number.MAX_SAFE_INTEGER, diff: null };
  }
  for (const p of new Set(paths)) {
    try {
      const type = (await git(repoPath, ["cat-file", "-t", `${sha}:${p}`])).trim();
      counts.set(p, type === "blob" ? countLines(await git(repoPath, ["show", `${sha}:${p}`])) : null);
    } catch {
      counts.set(p, null);
    }
  }
  let diff = null;
  try {
    const mergeBase = (await git(repoPath, ["merge-base", baseRef, sha])).trim();
    diff = parseDiffLines(await git(repoPath, ["diff", "--no-color", "--no-ext-diff", "-U3", "-M", mergeBase, sha]));
  } catch {
    diff = null;
  }
  return { available: true, lineCount: (p) => (counts.has(p) ? counts.get(p) : null), diff };
}

function ghWithInput(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("gh", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve(out);
      const e = new Error((err || out || `gh exited ${code}`).trim());
      e.stderr = err;
      e.stdout = out;
      reject(e);
    });
    child.stdin.end(input);
  });
}

/** POST one review. Returns { id, url, state }. */
async function postPullReview({ owner, repo, number, commitId, verb, body, comments }) {
  const payload = {
    commit_id: commitId,
    body,
    event: verb === "approve" ? "APPROVE" : "COMMENT",
    ...(comments.length
      ? {
          comments: comments.map((c) => ({
            path: c.path,
            line: c.line,
            side: c.side || "RIGHT",
            ...(c.start_line != null ? { start_line: c.start_line, start_side: c.side || "RIGHT" } : {}),
            body: c.body,
          })),
        }
      : {}),
  };
  const out = await ghWithInput(
    ["api", "--method", "POST", `repos/${owner}/${repo}/pulls/${number}/reviews`, "--input", "-"],
    JSON.stringify(payload),
  );
  let data = {};
  try {
    data = JSON.parse(out);
  } catch {}
  return { id: data.id || null, url: data.html_url || null, state: data.state || null };
}

async function fetchCurrentHead(prUrl) {
  try {
    const { stdout } = await execFileP("gh", ["pr", "view", prUrl, "--json", "headRefOid", "--jq", ".headRefOid"]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function errorWithCode(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * After the agent exits: read, validate, decide, post. Records everything on
 * the job. Returns { error } when the job should end in a clear error; the
 * caller throws it after the run summary is stored, so the agent's final text
 * stays on the job.
 *
 * deps is injectable for tests: { loadHeadFacts, postPullReview, fetchCurrentHead, fetchOwnPostsSince }.
 */
async function finalizeReview(job, helpers, opts, deps = {}) {
  const {
    meta,
    reviewFile,
    reviewedSha,
    repoPath,
    approval,
    run,
    ruleFiles = [],
    runStartedAt,
  } = opts;
  const d = {
    loadHeadFacts,
    postPullReview,
    fetchCurrentHead,
    fetchOwnPostsSince,
    ...deps,
  };
  const log = (message) => helpers.emit({ kind: "log", message });
  // Each run records its own result. A resume must not show the last run's.
  for (const k of ["postedReview", "reviewFileError", "ruleAnswers", "reviewDrops", "reviewProofs", "reviewDecision"]) delete job[k];
  const raw = await readReviewFile(reviewFile);
  await clearReviewFile(reviewFile);

  // The agent was told not to post. If it did anyway, posting again would put
  // two reviews on the PR: record it and leave GitHub as it is.
  const agentWrites = run?.agentWrites || [];
  let alreadyPosted = agentWrites.length > 0;
  if (!alreadyPosted) {
    try {
      const posts = await d.fetchOwnPostsSince(meta.url, runStartedAt);
      const seen = outcomeFromOwnPosts(posts);
      alreadyPosted = !!seen && seen !== "no_new_findings";
    } catch {}
  }
  if (alreadyPosted) {
    const reason = agentWrites.length
      ? `the agent ran a GitHub write itself, against instructions (${agentWrites[0]}); PR Snooze did not post a second review`
      : "this host's GitHub account already posted on the PR during the run; PR Snooze did not post a second review";
    job.postedReview = { posted: false, by: agentWrites.length ? "agent" : "unknown", reason };
    helpers.emit({ kind: "review_posted", ...job.postedReview });
    log(`Nothing posted by PR Snooze: ${reason}.`);
    return { error: null };
  }

  const parsed = parseReviewFile(raw);
  if (!parsed.ok) {
    job.reviewFileError = { errors: parsed.errors };
    helpers.emit({ kind: "review_file_invalid", errors: parsed.errors });
    log(`Nothing was posted: ${parsed.errors[0]}${parsed.errors.length > 1 ? ` (+${parsed.errors.length - 1} more)` : ""}.`);
    return { error: errorWithCode(`The agent's review file was ${raw == null ? "missing" : "invalid"}, so nothing was posted: ${parsed.errors.join("; ")}`, "REVIEW_FILE_INVALID") };
  }

  const review = parsed.review;
  const paths = [...review.findings.map((f) => f.path), ...review.comments.map((c) => c.path)];
  const facts = await d.loadHeadFacts({ repoPath, sha: reviewedSha, baseRef: `origin/${meta.baseRefName}`, paths });
  const validated = validateReview(review, {
    lineCount: facts.lineCount,
    diff: facts.diff,
    ruleFiles,
    toolCommands: run?.toolCommands || [],
  });
  if (!facts.available) validated.limited.push("the reviewed commit is not in the local clone, so findings could not be checked against it");

  const decision = decideReview({
    validated,
    requestedVerb: review.verb,
    autoApprove: !!approval?.autoApprove,
    withheld: approval?.withheld || null,
    ciPassed: approval?.ci?.passed || [],
    toolCommands: run?.toolCommands || [],
    hadItems: review.findings.length + review.comments.length > 0,
  });

  job.ruleAnswers = validated.ruleAnswers;
  job.reviewDrops = validated.drops.map((x) => ({ kind: x.kind, reason: x.reason, item: x.item }));
  job.reviewProofs = validated.proofs;
  job.reviewDecision = {
    requestedVerb: review.verb,
    verb: decision.verb,
    post: decision.post,
    reasons: decision.reasons,
    verifiedBy: review.verifiedBy,
    brokenRules: validated.brokenRules.length,
    unansweredRuleFiles: validated.unansweredRuleFiles,
    limited: validated.limited,
  };
  helpers.emit({
    kind: "review_validated",
    ruleAnswers: job.ruleAnswers,
    drops: job.reviewDrops,
    proofs: job.reviewProofs,
    moved: validated.moved.length,
    decision: job.reviewDecision,
  });
  for (const x of validated.drops) log(`Dropped ${x.kind.replace("_", " ")} (not posted): ${x.reason}.`);
  if (validated.moved.length) log(`${validated.moved.length} inline comment(s) on lines outside the diff moved into the review body.`);
  if (review.verb === "approve" && decision.verb === "comment") log(`Approval turned into a comment: ${decision.reasons.join("; ")}.`);

  if (!decision.post) {
    job.postedReview = { posted: false, reason: decision.reasons.join("; ") };
    helpers.emit({ kind: "review_posted", ...job.postedReview });
    log(`Nothing posted: ${job.postedReview.reason}.`);
    return { error: null };
  }

  const current = await d.fetchCurrentHead(meta.url);
  const headMovedTo = current && reviewedSha && current !== reviewedSha ? current : null;
  if (headMovedTo) {
    log(`The PR head moved to ${headMovedTo.slice(0, 7)} during the review. Posting against the reviewed commit ${reviewedSha.slice(0, 7)}.`);
  }

  let comments = validated.review.comments;
  let body = validated.review.body;
  let posted;
  try {
    posted = await d.postPullReview({ owner: meta.owner, repo: meta.repo, number: meta.number, commitId: reviewedSha, verb: decision.verb, body, comments });
  } catch (e) {
    // GitHub refuses the whole review when one inline comment does not fit its
    // diff. Keep the content: move every inline comment into the body and try once more.
    if (!comments.length) {
      return { error: errorWithCode(`Posting the review failed: ${e.message}`, "REVIEW_POST_FAILED") };
    }
    log(`GitHub refused the inline comments (${e.message.split("\n")[0]}). Retrying with them in the review body.`);
    const extra = comments.map((c) => `- \`${c.path}:${c.start_line != null ? `${c.start_line}-` : ""}${c.line}\` — ${c.body.trim().replace(/\n+/g, " ")}`);
    body = `${body}\n\n**Inline comments:**\n${extra.join("\n")}`;
    comments = [];
    try {
      posted = await d.postPullReview({ owner: meta.owner, repo: meta.repo, number: meta.number, commitId: reviewedSha, verb: decision.verb, body, comments });
    } catch (e2) {
      return { error: errorWithCode(`Posting the review failed: ${e2.message}`, "REVIEW_POST_FAILED") };
    }
  }

  job.postedReview = {
    posted: true,
    by: "prsnooze",
    verb: decision.verb,
    requestedVerb: review.verb,
    reasons: decision.reasons,
    commitId: reviewedSha,
    headMovedTo,
    inlineComments: comments.length,
    movedToBody: validated.moved.length,
    reviewId: posted.id,
    url: posted.url,
    postedAt: Date.now(),
  };
  job.outcome = decision.verb === "approve" ? "approved" : "commented";
  helpers.emit({ kind: "review_posted", ...job.postedReview });
  helpers.emit({ kind: "outcome_detected", outcome: job.outcome });
  log(`Posted one ${decision.verb === "approve" ? "approval" : "comment review"} on ${reviewedSha.slice(0, 7)} with ${comments.length} inline comment(s).`);
  return { error: null };
}

module.exports = {
  reviewFilePath,
  clearReviewFile,
  loadHeadFacts,
  postPullReview,
  finalizeReview,
  countLines,
};
