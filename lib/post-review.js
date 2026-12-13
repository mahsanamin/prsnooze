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
const { fetchOwnPostsSince, outcomeFromOwnPosts, fetchApprovalSignals, getSelfLogin } = require("./github");
const { classifySeverity, assessOthersOpenItems } = require("./approval-gate");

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
  const { stdout } = await execFileP("git", ["-C", repoPath, ...args], { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...opts });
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
    diff = parseDiffLines(await git(repoPath, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-U3", "-M", mergeBase, sha]));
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
    // A stalled connection must not hold the review, and the queue slot, forever.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 90_000);
    child.on("close", () => clearTimeout(timer));
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve(out);
      const e = new Error(timedOut ? "gh timed out after 90s" : (err || out || `gh exited ${code}`).trim());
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
    const { stdout } = await execFileP("gh", ["pr", "view", prUrl, "--json", "headRefOid", "--jq", ".headRefOid"], { timeout: 60_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

// A 5xx, a rate limit or a dropped connection at the last step used to throw
// away a finished, paid-for review. Those are tried again; a 4xx such as
// "line is not part of the diff" is GitHub's answer and is not.
function isTransientPostError(e) {
  return /HTTP 5\d\d|\b50[234]\b|rate limit|timed? ?out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|connection reset|TLS handshake|unexpected EOF/i.test(String(e?.message || ""));
}

// `landed` asks GitHub whether the failed attempt posted after all: a lost
// response is not a lost review, and trying again would put two on the PR. If
// GitHub cannot say, it is not tried again.
async function postWithRetry(post, { log, delays = [2_000, 8_000], landed } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await post();
    } catch (e) {
      if (attempt >= delays.length || !isTransientPostError(e)) throw e;
      log?.(`Posting failed (${String(e.message).split("\n")[0]}). Trying again in ${Math.round(delays[attempt] / 1000)}s.`);
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      if (landed) {
        const state = await landed();
        if (state === true) {
          log?.("GitHub shows the review was posted by the attempt that failed. Not posting again.");
          return { id: null, url: null };
        }
        if (state !== false) throw e;
      }
    }
  }
}

// An approving body opens with four labelled lines that describe the PR, and a
// PR that "fixes a race condition" is not a finding. Only the rest is read for
// severity.
function summaryLinesOut(body) {
  return String(body || "")
    .split("\n")
    .filter((l) => !/^\s*\*\*(?:Change|Checked|Verified by|Risk):?\*\*/i.test(l))
    .join("\n");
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
    rulesLeftOut = [],
    runStartedAt,
  } = opts;
  const d = {
    loadHeadFacts,
    postPullReview,
    fetchCurrentHead,
    fetchOwnPostsSince,
    fetchApprovalSignals,
    getSelfLogin,
    ...deps,
  };
  const log = (message) => helpers.emit({ kind: "log", message });
  // Each run records its own result. A resume must not show the last run's.
  for (const k of ["postedReview", "reviewFileError", "ruleAnswers", "reviewDrops", "reviewProofs", "reviewDecision", "reviewFindings"]) delete job[k];
  const raw = await readReviewFile(reviewFile);
  await clearReviewFile(reviewFile);

  // The agent was told not to post. If it did anyway, posting again would put
  // two reviews on the PR: record it and leave GitHub as it is. GitHub is the
  // record of what was posted. A command that only looked like a write (the
  // prompt itself asks for `gh api .../pulls/N/comments`) used to count as a
  // post here, and the finished review was thrown away.
  const agentWrites = run?.agentWrites || [];
  let posts = null;
  try {
    posts = await d.fetchOwnPostsSince(meta.url, runStartedAt);
  } catch {}
  const seen = outcomeFromOwnPosts(posts);
  const alreadyPosted = seen ? seen !== "no_new_findings" : agentWrites.length > 0;
  if (alreadyPosted) {
    const reason = agentWrites.length
      ? `the agent ran a GitHub write itself, against instructions (${agentWrites[0]}); PR Snooze did not post a second review`
      : "this host's GitHub account already posted on the PR during the run; PR Snooze did not post a second review";
    job.postedReview = { posted: false, by: agentWrites.length ? "agent" : "unknown", reason };
    helpers.emit({ kind: "review_posted", ...job.postedReview });
    log(`Nothing posted by PR Snooze: ${reason}.`);
    // An approval that did not come from PR Snooze's code passed none of its
    // checks: no CI gate, no sensitive-path gate, no evidence. Say so loudly.
    // An approval from just before the run (the last review, or the Approve
    // button) is inside the lookup's grace minute and is not this run's.
    if (seen === "approved" && (agentWrites.length || posts.approvedInRun !== false)) {
      return {
        error: errorWithCode(
          agentWrites.length
            ? "The agent approved this PR itself, against instructions. That approval passed none of PR Snooze's checks. Look at the PR and dismiss the approval if it should not stand."
            : "An approval was posted on this PR from this host's GitHub account during the run, and not by this review. If you approved it yourself, nothing is wrong. If not, it passed none of PR Snooze's checks: look at the PR and dismiss it.",
          "UNCHECKED_APPROVAL",
        ),
      };
    }
    return { error: null };
  }
  if (agentWrites.length) log(`A command looked like a GitHub write (${agentWrites[0]}), but GitHub shows nothing posted from this account during the run.`);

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
  // Rules the agent never saw cannot have been answered, so they hold an approval.
  for (const o of rulesLeftOut) validated.limited.push(`the project rules in ${o.path} were not given to the reviewer (${o.reason})`);

  const decision = decideReview({
    validated,
    requestedVerb: review.verb,
    autoApprove: !!approval?.autoApprove,
    withheld: approval?.withheld || null,
    ciPassed: approval?.ci?.passed || [],
    toolCommands: run?.toolCommands || [],
    hadItems: review.findings.length + review.comments.length > 0,
    bodySeverity: review.verb === "approve"
      ? [summaryLinesOut(validated.review.body), ...validated.review.comments.map((c) => c.body)]
          .map((text) => classifySeverity(text))
          .sort((a, b) => (a.level === "critical" ? -1 : b.level === "critical" ? 1 : a.level === "major" ? -1 : b.level === "major" ? 1 : 0))[0]
      : null,
  });

  // An approval is for one commit. GitHub keeps an approval on an older commit
  // unless the repo dismisses stale reviews, so an author could push after the
  // review started and still collect it. Approve only when GitHub confirms the
  // head is still the reviewed commit; a head that cannot be read counts as moved.
  let current = null;
  if (decision.post) current = await d.fetchCurrentHead(meta.url);
  const headMovedTo = current && reviewedSha && current !== reviewedSha ? current : null;
  if (decision.post && decision.verb === "approve" && !(current && reviewedSha && current === reviewedSha)) {
    decision.verb = "comment";
    decision.reasons.push(
      headMovedTo
        ? `the PR head moved to ${headMovedTo.slice(0, 7)} during the review, so the reviewed commit is no longer what would merge`
        : "GitHub did not confirm the PR head is still the reviewed commit",
    );
  }

  // Another reviewer's requested changes, or their open critical or major
  // thread, stops the Approve button. It stops an automatic approval too.
  if (decision.post && decision.verb === "approve") {
    let others;
    try {
      others = assessOthersOpenItems({ signals: await d.fetchApprovalSignals(meta.url), hostLogin: await d.getSelfLogin() });
    } catch (e) {
      others = { blocked: true, reasons: [`other reviewers' open items could not be read (${e.message})`] };
    }
    if (others.blocked) {
      decision.verb = "comment";
      decision.reasons.push(...others.reasons);
    }
  }

  job.ruleAnswers = validated.ruleAnswers;
  job.reviewDrops = validated.drops.map((x) => ({ kind: x.kind, reason: x.reason, item: x.item }));
  job.reviewProofs = validated.proofs;
  // The findings that passed the checks, kept so a later run or a report can
  // tell what was raised without re-reading the posted text.
  job.reviewFindings = validated.review.findings.map((f) => ({ ...f }));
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
    return { error: decision.blocked ? errorWithCode(`Nothing was posted: ${job.postedReview.reason}. Resume the review to have it written again.`, "REVIEW_FILE_INVALID") : null };
  }

  if (headMovedTo) {
    log(`The PR head moved to ${headMovedTo.slice(0, 7)} during the review. Posting against the reviewed commit ${reviewedSha.slice(0, 7)}.`);
  }

  let comments = validated.review.comments;
  let body = validated.review.body;
  let posted;
  try {
    posted = await postWithRetry(() => d.postPullReview({ owner: meta.owner, repo: meta.repo, number: meta.number, commitId: reviewedSha, verb: decision.verb, body, comments }), {
      log,
      delays: d.retryDelaysMs,
      landed: async () => {
        try {
          const now = outcomeFromOwnPosts(await d.fetchOwnPostsSince(meta.url, runStartedAt));
          return now == null ? null : now !== "no_new_findings";
        } catch {
          return null;
        }
      },
    });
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
  isTransientPostError,
  postWithRetry,
  summaryLinesOut,
};
