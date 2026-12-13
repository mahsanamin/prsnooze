const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileRaw = promisify(execFile);
// Every `gh` call gets a deadline unless it sets its own. One stalled
// connection used to hold a review, and its place in the queue, until restart.
const execFileP = (cmd, args, opts = {}) => execFileRaw(cmd, args, { timeout: 60_000, ...opts });

// Owner and repo are limited to the characters GitHub allows, and whatever
// follows the PR number (a /files tab, a #fragment, a query) must still look
// like part of a URL. The URL goes into the review prompt, so free text after
// it would reach the agent as instructions from whoever queued the review.
const PR_URL_RE = /^https?:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_-]*)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#][^\s]*)?$/i;

function parsePrUrl(input) {
  // A URL pasted out of a sentence keeps its bracket or full stop.
  const raw = String(input || "").trim().replace(/^</, "").replace(/[.,;:)>\]]+$/, "");
  const m = raw.match(PR_URL_RE);
  if (!m) {
    const err = new Error(
      `Not a GitHub PR URL: "${raw.slice(0, 200)}". Expected https://github.com/<owner>/<repo>/pull/<number>`,
    );
    err.code = "INVALID_PR_URL";
    throw err;
  }
  const [, owner, repoRaw, numStr] = m;
  const repo = repoRaw.replace(/\.git$/, "");
  const number = Number(numStr);
  return {
    // Rebuilt from the parsed parts, never the text that was typed.
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
    owner,
    repo,
    number,
    nameWithOwner: `${owner}/${repo}`,
  };
}

/**
 * A PR that is merged or closed is NOT a failure. Nothing went wrong; there is
 * simply no PR left to review, usually because it merged while the job sat in
 * the queue. `skip` tells the queue to end the job cleanly, so it reads as
 * skipped instead of a red ✗ the user is expected to go and look at.
 */
function notOpenError(rawState) {
  const state = String(rawState || "").toLowerCase();
  const err = new Error(`PR is ${state}, not open, so there is nothing to review.`);
  err.code = "PR_NOT_OPEN";
  err.skip = true;
  err.skipReason = "pr_not_open";
  err.skipMessage =
    state === "merged"
      ? "Nothing to review: this PR was already merged."
      : "Nothing to review: this PR is closed.";
  return err;
}

async function fetchPrMetadata(prUrl) {
  const parsed = parsePrUrl(prUrl);
  const fields = [
    "number",
    "title",
    "state",
    "url",
    "baseRefName",
    "headRefName",
    "author",
    "isDraft",
    "mergeable",
    "additions",
    "deletions",
    "changedFiles",
    "files",
    "headRefOid",
    "headRepository",
    "headRepositoryOwner",
    "reviews",
  ].join(",");
  let stdout;
  try {
    ({ stdout } = await execFileP("gh", ["pr", "view", parsed.url, "--json", fields], {
      maxBuffer: 4 * 1024 * 1024,
    }));
  } catch (e) {
    const err = new Error(
      `gh pr view failed for ${parsed.url}. Check that gh is authenticated (gh auth status) and you can access this repo.\n${e.stderr || e.message}`,
    );
    err.code = "GH_FAILED";
    err.cause = e;
    throw err;
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch (e) {
    const err = new Error(`Could not parse gh output as JSON: ${e.message}`);
    err.code = "GH_PARSE";
    throw err;
  }
  if (data.state && data.state !== "OPEN") throw notOpenError(data.state);
  const files = Array.isArray(data.files) ? data.files : [];
  const sizeBreakdown = classifyDiffFiles(files);
  // `gh pr view` lists at most the first 100 files. "Every file is docs" can
  // only be said when every file was seen.
  const sawEveryFile = !(Number(data.changedFiles) > files.length);
  const triviality = sawEveryFile ? classifyTriviality(files) : null;
  const headRepoOwner = data.headRepositoryOwner?.login || parsed.owner;
  const headRepoName = data.headRepository?.name || parsed.repo;

  return {
    ...parsed,
    title: data.title || "",
    state: data.state || "",
    baseRefName: data.baseRefName,
    headRefName: data.headRefName,
    headRefOid: data.headRefOid || "",
    headRepoOwner,
    headRepoName,
    authorLogin: data.author?.login || "",
    isDraft: !!data.isDraft,
    additions: data.additions ?? 0,
    deletions: data.deletions ?? 0,
    changedFiles: data.changedFiles ?? 0,
    reviews: Array.isArray(data.reviews) ? data.reviews : [],
    triviality,
    ...sizeBreakdown,
  };
}

// Memoized self-login (the gh-authenticated user) — used to detect "have I
// already reviewed this commit?" so we don't double-post.
let _selfLogin = null;
async function getSelfLogin() {
  if (_selfLogin) return _selfLogin;
  try {
    const { stdout } = await execFileP("gh", ["api", "user", "--jq", ".login"], {
      maxBuffer: 1024 * 1024,
    });
    _selfLogin = stdout.trim();
    return _selfLogin;
  } catch {
    return null; // network/auth issue — caller decides
  }
}

function hasOwnReviewOnSha(reviews, sha, selfLogin) {
  if (!Array.isArray(reviews) || !sha || !selfLogin) return false;
  return reviews.some(
    (r) =>
      r?.commit?.oid === sha &&
      r?.author?.login === selfLogin &&
      ["COMMENTED", "APPROVED", "CHANGES_REQUESTED"].includes(r?.state),
  );
}

// Coarse "is this PR trivial enough to keep the review terse?" classifier.
// Returns null when not trivial, or { kind } when it matches a known shape.
function classifyTriviality(files) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const paths = files.map((f) => f.path || f.filename || "");
  const allDocs = paths.every((p) =>
    /(^|\/)(README|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|LICENSE)(\.|$)|\.(md|mdx|rst|txt)$/i.test(p),
  );
  if (allDocs) return { kind: "docs" };
  const depsManifests = [
    /(^|\/)package\.json$/,
    /(^|\/)package-lock\.json$/,
    /(^|\/)yarn\.lock$/,
    /(^|\/)pnpm-lock\.yaml$/,
    /(^|\/)go\.mod$/,
    /(^|\/)go\.sum$/,
    /(^|\/)Pipfile\.lock$/,
    /(^|\/)poetry\.lock$/,
    /(^|\/)requirements.*\.txt$/,
    /(^|\/)Gemfile\.lock$/,
    /(^|\/)Cargo\.lock$/,
    /(^|\/)Cargo\.toml$/,
    /(^|\/)build\.gradle(\.kts)?$/,
    /(^|\/)pom\.xml$/,
  ];
  const allDeps = paths.every((p) => depsManifests.some((re) => re.test(p)));
  if (allDeps) return { kind: "deps" };
  return null;
}

// Path patterns that mark a file as test code, across common ecosystems.
// Order matters only for performance — anything matching = test.
const TEST_PATH_PATTERNS = [
  /(^|\/)tests?\//i,                               // tests/, test/
  /(^|\/)__tests?__\//i,                            // __tests__/
  /(^|\/)spec\//i,                                  // spec/
  /(^|\/)e2e\//i,                                   // e2e/
  /(^|\/)cypress\//i,                               // cypress/
  /(^|\/)integration[-_]?tests?\//i,                // integration-tests/, integration_test/
  /(^|\/)src\/test\//i,                             // Java/Gradle/Kotlin convention
  /\.(test|spec)\.(js|jsx|ts|tsx|mjs|cjs)$/i,       // foo.test.ts, bar.spec.js
  /_test\.go$/i,                                    // foo_test.go
  /(^|\/)test_[^/]*\.py$/i,                         // test_foo.py
  /_test\.py$/i,                                    // foo_test.py
  /_spec\.rb$/i,                                    // foo_spec.rb
  /(Tests?|IntegrationTests?|Spec)\.(java|kt|kts|scala|groovy)$/i,
];

function isTestPath(p) {
  if (!p) return false;
  return TEST_PATH_PATTERNS.some((re) => re.test(p));
}

function classifyDiffFiles(files) {
  const out = {
    testFiles: 0,
    testAdditions: 0,
    testDeletions: 0,
    prodFiles: 0,
    prodAdditions: 0,
    prodDeletions: 0,
    fileBreakdown: [], // [{path, additions, deletions, isTest}]
  };
  for (const f of files) {
    const path = f.path || f.filename || "";
    const adds = f.additions ?? 0;
    const dels = f.deletions ?? 0;
    const isTest = isTestPath(path);
    out.fileBreakdown.push({ path, additions: adds, deletions: dels, isTest });
    if (isTest) {
      out.testFiles += 1;
      out.testAdditions += adds;
      out.testDeletions += dels;
    } else {
      out.prodFiles += 1;
      out.prodAdditions += adds;
      out.prodDeletions += dels;
    }
  }
  return out;
}

// Given the fileBreakdown from classifyDiffFiles, return the list of prod
// file paths that have a matching-name test file also changed in the PR.
// Match rules (strict): the test file's basename maps to the prod file's
// basename via one of these conventions:
//   Foo.java              ↔ FooTest.java, FooIntegrationTest.java, FooSpec.java
//   foo.ts / foo.tsx      ↔ foo.test.ts(x), foo.spec.ts(x)
//   foo.js                ↔ foo.test.js, foo.spec.js
//   foo.go                ↔ foo_test.go
//   foo.py                ↔ test_foo.py, foo_test.py
//   foo.rb                ↔ foo_spec.rb
//   foo.kt / foo.scala    ↔ FooTest.kt, FooSpec.kt, etc.
function findMatchingTests(fileBreakdown) {
  if (!Array.isArray(fileBreakdown)) return [];
  const prod = fileBreakdown.filter((f) => !f.isTest);
  const tests = fileBreakdown.filter((f) => f.isTest);
  if (prod.length === 0 || tests.length === 0) return [];

  const testBasenames = new Set(
    tests.map((t) => t.path.split("/").pop()).filter(Boolean),
  );

  const matched = [];
  for (const p of prod) {
    const base = p.path.split("/").pop();
    if (!base) continue;
    const dot = base.lastIndexOf(".");
    if (dot <= 0) continue;
    const stem = base.slice(0, dot);
    const ext = base.slice(dot); // includes leading "."

    const candidates = [
      `${stem}Test${ext}`,
      `${stem}IntegrationTest${ext}`,
      `${stem}Spec${ext}`,
      `${stem}.test${ext}`,
      `${stem}.spec${ext}`,
      `${stem}_test${ext}`,
      `${stem}_spec${ext}`,
      `test_${stem}${ext}`,
    ];
    if (candidates.some((c) => testBasenames.has(c))) {
      matched.push(p.path);
    }
  }
  return matched;
}

// --------------------------------------------------------------- resume ----
// Deciding whether a finished review is worth resuming. Kept in two halves on
// purpose: fetchResumeSignals() does the `gh` I/O, assessResumability() is pure
// so the decision can be tested without a GitHub account or a network.

/**
 * The PR's current state, and nothing else. One cheap `gh pr view`.
 *
 * This exists apart from fetchResumeSignals because the two questions are
 * different: resuming asks "is there new work to look at", approving only asks
 * "is this PR still open and unapproved". Resume signals are also unavailable
 * for a review with no recorded Claude session (assessResumability short-circuits
 * on NO_SESSION before it reads state), and whether a PR is merged has nothing
 * to do with whether we kept a session id.
 *
 * Never throws: an unreachable GitHub is reported as an unknown state, so the
 * caller can decide what to do with "don't know" rather than handling an error.
 */
async function fetchPrState(prUrl) {
  try {
    // Inside the try on purpose. parsePrUrl throws on a URL it can't parse, and
    // a corrupt or legacy job file must not turn a read-only probe into an
    // unhandled rejection — "never throws" is the whole contract here.
    const parsed = parsePrUrl(prUrl);
    const { stdout } = await execFileP(
      "gh",
      ["pr", "view", parsed.url, "--json", "number,state,reviewDecision,isDraft"],
      { maxBuffer: 1024 * 1024, timeout: 20000 },
    );
    const pr = JSON.parse(stdout);
    const state = String(pr.state || "").toUpperCase();
    return {
      ok: true,
      state,                                     // OPEN | MERGED | CLOSED
      merged: state === "MERGED",
      open: state === "OPEN",
      isDraft: !!pr.isDraft,
      reviewDecision: pr.reviewDecision || null, // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
      approved: String(pr.reviewDecision || "").toUpperCase() === "APPROVED",
    };
  } catch (e) {
    return {
      ok: false,
      state: "",
      merged: false,
      open: false,
      approved: false,
      error: (e.stderr || e.message || "gh pr view failed").toString().trim(),
    };
  }
}

/**
 * Read-only probe of everything that decides "should this review be resumed?".
 * Unlike fetchPrMetadata this does NOT throw on a closed/merged PR — a merged PR
 * is an answer ("nothing to resume"), not an error.
 */
async function fetchResumeSignals(prUrl) {
  const parsed = parsePrUrl(prUrl);
  const fields = ["number", "state", "reviewDecision", "headRefOid", "author", "reviews", "comments", "commits"].join(",");
  let pr = null;
  let error = null;
  try {
    const { stdout } = await execFileP("gh", ["pr", "view", parsed.url, "--json", fields], { maxBuffer: 8 * 1024 * 1024 });
    pr = JSON.parse(stdout);
  } catch (e) {
    error = (e.stderr || e.message || "gh pr view failed").toString().trim();
  }
  // Inline review-comment replies live on a different endpoint than issue
  // comments — this is where "the author answered your comment" actually shows
  // up, so it's worth the second call. A failure here is not fatal.
  let inlineComments = [];
  if (pr) {
    try {
      const { stdout } = await execFileP(
        "gh",
        ["api", `repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}/comments`, "--paginate"],
        { maxBuffer: 8 * 1024 * 1024 },
      );
      const parsedJson = JSON.parse(stdout);
      if (Array.isArray(parsedJson)) inlineComments = parsedJson;
    } catch {
      inlineComments = [];
    }
  }
  const selfLogin = await getSelfLogin();
  return { pr, inlineComments, selfLogin, error };
}

const ts = (v) => { const t = Date.parse(v || ""); return Number.isFinite(t) ? t : 0; };

/**
 * Pure decision. Given the PR's current state and what we knew when the review
 * ran, say whether resuming makes sense and why.
 *
 * @param {object}   a
 * @param {object}   a.pr            `gh pr view --json …` payload
 * @param {object[]} a.inlineComments PR review comments (inline), newest anywhere
 * @param {string}   a.selfLogin     the gh identity prsnooze reviews as
 * @param {string}   a.reviewedSha   head SHA at the time of the last review
 * @param {number}   a.reviewedAt    epoch ms of the last review
 * @param {boolean}  a.hasSession    is there a Claude session to resume at all
 * @returns {{resumable: boolean, code: string, reason: string, signals: object}}
 */
function assessResumability({ pr, inlineComments = [], selfLogin = null, reviewedSha = "", reviewedAt = 0, hasSession = true }) {
  const verdict = (resumable, code, reason, signals = {}) => ({ resumable, code, reason, signals });

  if (!hasSession) {
    return verdict(false, "NO_SESSION", "No Claude session was recorded for this review, so there's nothing to resume — start a fresh review instead.");
  }
  if (!pr) {
    return verdict(false, "UNKNOWN", "Couldn't reach GitHub to check the PR's current state.");
  }

  const state = String(pr.state || "").toUpperCase();
  const reviews = Array.isArray(pr.reviews) ? pr.reviews : [];
  const commits = Array.isArray(pr.commits) ? pr.commits : [];
  const issueComments = Array.isArray(pr.comments) ? pr.comments : [];
  const authorLogin = pr.author?.login || "";

  // Our own last review wins over the caller's timestamp when we can see it —
  // it's the authoritative "everything before this, we already looked at".
  const ourReviews = selfLogin ? reviews.filter((r) => r?.author?.login === selfLogin) : [];
  const ourLastReviewAt = ourReviews.reduce((max, r) => Math.max(max, ts(r.submittedAt)), 0);
  const since = Math.max(ourLastReviewAt, reviewedAt || 0);

  const signals = {
    prState: state,
    reviewDecision: pr.reviewDecision || null,
    headRefOid: pr.headRefOid || "",
    reviewedSha: reviewedSha || "",
    since,
    ourLastReviewAt,
    authorLogin,
  };

  if (state && state !== "OPEN") {
    return verdict(false, "PR_CLOSED", `The PR is ${state.toLowerCase()} — there's nothing left to review.`, signals);
  }

  // Already approved: by anyone (GitHub's own decision) or by us specifically.
  const weApproved = ourReviews.some((r) => String(r.state).toUpperCase() === "APPROVED");
  const decisionApproved = String(pr.reviewDecision || "").toUpperCase() === "APPROVED";
  signals.approvedByUs = weApproved;
  if (weApproved || decisionApproved) {
    return verdict(
      false,
      "APPROVED",
      weApproved ? "You already approved this PR — no follow-up review needed." : "The PR is already approved — no follow-up review needed.",
      signals,
    );
  }

  // What's new since we looked?
  const newCommits = commits.filter((c) => ts(c.committedDate) > since);
  const headMoved = !!(reviewedSha && pr.headRefOid && reviewedSha !== pr.headRefOid);
  signals.newCommitCount = newCommits.length;
  signals.headMoved = headMoved;

  // Replies to OUR inline comments, and anything the author said since.
  const ourCommentIds = new Set(
    inlineComments.filter((c) => selfLogin && c?.user?.login === selfLogin).map((c) => c.id),
  );
  const repliesToUs = inlineComments.filter(
    (c) => c?.in_reply_to_id && ourCommentIds.has(c.in_reply_to_id) && c?.user?.login !== selfLogin,
  );
  const otherNewComments = [...inlineComments, ...issueComments].filter((c) => {
    const login = c?.user?.login || c?.author?.login || "";
    const at = ts(c.created_at || c.createdAt);
    return login && login !== selfLogin && at > since;
  });
  signals.replyCount = repliesToUs.length;
  signals.newCommentCount = otherNewComments.length;
  signals.authorResponded = otherNewComments.some((c) => (c?.user?.login || c?.author?.login) === authorLogin);

  const parts = [];
  if (newCommits.length) parts.push(`${newCommits.length} new commit${newCommits.length === 1 ? "" : "s"}`);
  else if (headMoved) parts.push("the branch moved");
  if (repliesToUs.length) parts.push(`${repliesToUs.length} repl${repliesToUs.length === 1 ? "y" : "ies"} to your comments`);
  else if (signals.authorResponded) parts.push(`a reply from @${authorLogin}`);
  else if (otherNewComments.length) parts.push(`${otherNewComments.length} new comment${otherNewComments.length === 1 ? "" : "s"}`);

  if (parts.length) {
    return verdict(true, "HAS_UPDATES", `${parts.join(" and ")} since your review — worth re-checking whether the comments were addressed.`, signals);
  }

  return verdict(false, "NOTHING_NEW", "Nothing has changed since your review — no new commits and no replies to your comments.", signals);
}


// ------------------------------------------------------- posted outcome ----
// What did we actually post? Sniffing the Bash commands Claude ran is a guess:
// it misses any form the pattern doesn't know (short flags, `gh api`, a wrapper
// script), and it can't tell a command that ran from one that failed. GitHub
// knows. These two are the authoritative check, again split into I/O and a pure
// decision so the decision is testable.

/**
 * Everything WE posted on this PR at or after `sinceMs`, as seen by GitHub.
 * `checked: false` means the lookup itself failed — the caller must not read
 * "nothing found" as "nothing posted".
 */
async function fetchOwnPostsSince(prUrl, sinceMs) {
  const parsed = parsePrUrl(prUrl);
  const selfLogin = await getSelfLogin();
  if (!selfLogin) return { checked: false, reason: "gh identity unknown", reviews: [], comments: 0, inline: 0 };
  try {
    const { stdout } = await execFileP("gh", ["pr", "view", parsed.url, "--json", "reviews,comments"], {
      maxBuffer: 8 * 1024 * 1024,
    });
    const data = JSON.parse(stdout);
    const cutoff = Number(sinceMs) || 0;
    // A small grace window: the review is posted moments before the process
    // exits, and clock skew between us and GitHub shouldn't lose it.
    const floor = cutoff - 60_000;
    const mine = (arr, at, who) =>
      (Array.isArray(arr) ? arr : []).filter((x) => {
        const login = who(x);
        const t = Date.parse(at(x) || "");
        return login === selfLogin && Number.isFinite(t) && t >= floor;
      });
    const ownReviews = mine(data.reviews, (r) => r.submittedAt, (r) => r?.author?.login);
    const reviews = ownReviews.map((r) => String(r.state || "").toUpperCase());
    // Without the grace minute: was an approval submitted after the run began?
    const approvedInRun = ownReviews.some(
      (r) => String(r.state || "").toUpperCase() === "APPROVED" && Date.parse(r.submittedAt) >= cutoff,
    );
    const comments = mine(data.comments, (c) => c.createdAt, (c) => c?.author?.login).length;

    let inline = 0;
    try {
      const { stdout: raw } = await execFileP(
        "gh",
        ["api", `repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}/comments`, "--paginate"],
        { maxBuffer: 8 * 1024 * 1024 },
      );
      const list = JSON.parse(raw);
      inline = mine(list, (c) => c.created_at, (c) => c?.user?.login).length;
    } catch {
      // Inline comments are a bonus signal; reviews/comments already decide it.
    }
    return { checked: true, reviews, comments, inline, selfLogin, approvedInRun };
  } catch (e) {
    return { checked: false, reason: (e.stderr || e.message || "gh failed").toString().trim(), reviews: [], comments: 0, inline: 0 };
  }
}

/**
 * Turn that into an outcome. Returns null when GitHub couldn't be consulted, so
 * the caller can fall back instead of asserting something untrue.
 */
function outcomeFromOwnPosts(posts) {
  if (!posts || !posts.checked) return null;
  const states = Array.isArray(posts.reviews) ? posts.reviews : [];
  // Strongest signal first: an approval or a change request outranks a plain
  // comment posted in the same run.
  if (states.includes("APPROVED")) return "approved";
  if (states.includes("CHANGES_REQUESTED")) return "changes_requested";
  if (states.includes("COMMENTED")) return "commented";
  if ((posts.comments || 0) > 0 || (posts.inline || 0) > 0) return "commented";
  return "no_new_findings";
}

/**
 * Should this resume request run? Pure, so the rule that matters most — force
 * cannot override a merged or closed PR — is pinned down by tests rather than
 * living inline in a route handler.
 *
 * `forcible` tells the caller whether offering a Force button makes any sense.
 */
function resumeGate({ assessment, forced }) {
  const code = assessment?.code;
  // Nothing to review, or nothing to resume with: force changes neither.
  if (code === "PR_CLOSED" || code === "NO_SESSION") {
    return { allow: false, forcible: false, reason: assessment.reason };
  }
  if (assessment?.resumable) return { allow: true, forcible: true, reason: assessment.reason };
  // Everything else is advice — an approved PR or an unchanged one can still be
  // re-reviewed on purpose.
  if (forced) return { allow: true, forcible: true, reason: `forced — ${assessment?.reason || "no reason given"}` };
  return { allow: false, forcible: true, reason: assessment?.reason || "not resumable" };
}

// Everything the forced-approve gate needs, in one read-only call that never
// throws. Two things here are not available from `gh pr view --json`, which is
// why this is GraphQL and not a third variant of the REST probes above:
//
//   - reviewThreads.isResolved — whether an inline comment has been answered.
//     The REST comments endpoint has no notion of a resolved thread at all, so
//     without this every old nit would look like an open blocker forever.
//   - reviews[].commit.oid — which commit a review body was written against,
//     so findings on code the author has since replaced don't hold up an
//     approval of the code that replaced it.
//
// Shaped into plain objects here so lib/approval-gate.js stays pure and knows
// nothing about GitHub's payloads.
const APPROVAL_SIGNALS_QUERY = `
query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      number state isDraft reviewDecision headRefOid
      author{login}
      reviewThreads(first:100){
        pageInfo{hasNextPage}
        nodes{
          isResolved isOutdated path line originalLine
          comments(first:20){nodes{body path line originalLine author{login}}}
        }
      }
      reviews(last:50){nodes{state body submittedAt author{login} commit{oid}}}
      latestOpinionatedReviews(first:50){nodes{state author{login}}}
    }
  }
}`;

async function fetchApprovalSignals(prUrl) {
  try {
    // Inside the try: parsePrUrl throws on a URL it can't read, and a legacy or
    // corrupt job file must not turn a read-only probe into a crash. The gate
    // treats ok:false as "hold the approval", which is the right answer for an
    // unparseable PR URL too.
    const parsed = parsePrUrl(prUrl);
    const { stdout } = await execFileP(
      "gh",
      [
        "api", "graphql",
        "-f", `query=${APPROVAL_SIGNALS_QUERY}`,
        "-f", `owner=${parsed.owner}`,
        "-f", `repo=${parsed.repo}`,
        "-F", `number=${parsed.number}`,
      ],
      { maxBuffer: 8 * 1024 * 1024, timeout: 20000 },
    );
    const payload = JSON.parse(stdout);
    const pr = payload?.data?.repository?.pullRequest;
    if (!pr) {
      const why = (payload?.errors || []).map((e) => e.message).join("; ");
      return { ok: false, error: why || "GitHub returned no pull request" };
    }
    // An open critical thread past the first 100 would be invisible, and this
    // gate refuses when it cannot see everything.
    if (pr.reviewThreads?.pageInfo?.hasNextPage) {
      return { ok: false, error: "this PR has more than 100 review threads, more than PR Snooze reads" };
    }
    const threads = (pr.reviewThreads?.nodes || []).filter(Boolean).map((t) => ({
      isResolved: !!t.isResolved,
      isOutdated: !!t.isOutdated,
      path: t.path || null,
      line: t.line || t.originalLine || null,
      comments: (t.comments?.nodes || []).filter(Boolean).map((c) => ({
        body: c.body || "",
        author: c.author?.login || null,
        path: c.path || t.path || null,
        line: c.line || c.originalLine || null,
      })),
    }));
    return {
      ok: true,
      number: pr.number,
      state: String(pr.state || "").toUpperCase(),
      isDraft: !!pr.isDraft,
      reviewDecision: pr.reviewDecision || null,
      headRefOid: pr.headRefOid || "",
      authorLogin: pr.author?.login || null,
      threads,
      reviews: (pr.reviews?.nodes || []).filter(Boolean).map((r) => ({
        state: String(r.state || "").toUpperCase(),
        body: r.body || "",
        submittedAt: r.submittedAt || null,
        author: r.author?.login || null,
        commitOid: r.commit?.oid || null,
      })),
      latestReviews: (pr.latestOpinionatedReviews?.nodes || []).filter(Boolean).map((r) => ({
        state: String(r.state || "").toUpperCase(),
        author: r.author?.login || null,
      })),
    };
  } catch (e) {
    return {
      ok: false,
      error: (e.stderr || e.message || "gh api graphql failed").toString().trim().split("\n").slice(-2).join(" "),
    };
  }
}

// CI on one exact commit, for the auto-approve gate. Reads check runs (latest
// per name, so a re-run replaces the failed attempt) and commit statuses for
// the SHA the worktree is checked out at, not whatever the PR head is by now.
async function fetchCiChecks(prUrl, sha) {
  try {
    const { owner, repo } = parsePrUrl(prUrl);
    if (!/^[0-9a-f]{7,40}$/i.test(String(sha || ""))) return { ok: false, error: "no head commit to check" };
    const api = async (p) => {
      const { stdout } = await execFileP("gh", ["api", "--paginate", "--slurp", p], { maxBuffer: 8 * 1024 * 1024, timeout: 20000 });
      return JSON.parse(stdout);
    };
    const [runPages, statusPages] = await Promise.all([
      api(`repos/${owner}/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100`),
      api(`repos/${owner}/${repo}/commits/${sha}/status?per_page=100`),
    ]);
    const checks = [];
    for (const page of runPages) {
      for (const r of page?.check_runs || []) {
        checks.push({ name: r.name, status: String(r.status || "").toLowerCase(), conclusion: String(r.conclusion || "").toLowerCase() });
      }
    }
    for (const page of statusPages) {
      for (const s of page?.statuses || []) {
        const state = String(s.state || "").toLowerCase();
        checks.push({ name: s.context, status: state === "pending" ? "in_progress" : "completed", conclusion: state });
      }
    }
    return { ok: true, checks };
  } catch (e) {
    return {
      ok: false,
      error: (e.stderr || e.message || "gh api failed").toString().trim().split("\n").slice(-1).join(" "),
    };
  }
}

// Every file a PR changes, for the sensitive-path gate. Includes the old name
// of a renamed file: moving a workflow out of .github/workflows is a change to
// CI too. GitHub stops listing at 3000 files, so a list shorter than the PR's
// own count is reported as incomplete rather than treated as the whole PR.
//
// GitHub lists the files of the PR's head at the time of the call, not of a
// given commit. So with `expectedHead`, the head is read again after the list
// and a head that moved meanwhile fails closed: the list might describe a
// different commit from the one being reviewed.
async function fetchChangedFiles(prUrl, { expectedCount = null, expectedHead = null } = {}) {
  try {
    const { owner, repo, number } = parsePrUrl(prUrl);
    const { stdout } = await execFileP(
      "gh",
      ["api", "--paginate", "--slurp", `repos/${owner}/${repo}/pulls/${number}/files?per_page=100`],
      { maxBuffer: 32 * 1024 * 1024, timeout: 30000 },
    );
    const pages = JSON.parse(stdout);
    const entries = [];
    for (const page of Array.isArray(pages) ? pages : []) {
      for (const f of Array.isArray(page) ? page : []) entries.push(f);
    }
    let headAfter = null;
    if (expectedHead) {
      const { stdout: headOut } = await execFileP(
        "gh",
        ["api", `repos/${owner}/${repo}/pulls/${number}`, "--jq", ".head.sha"],
        { maxBuffer: 1024 * 1024, timeout: 20000 },
      );
      headAfter = headOut.trim();
    }
    return changedFilesFromEntries(entries, { expectedCount, expectedHead, headAfter });
  } catch (e) {
    return {
      ok: false,
      error: (e.stderr || e.message || "gh api failed").toString().trim().split("\n").slice(-1).join(" "),
    };
  }
}

// Pure half of fetchChangedFiles, so the completeness rule can be tested.
function changedFilesFromEntries(entries, { expectedCount = null, expectedHead = null, headAfter = null } = {}) {
  if (expectedHead && headAfter !== expectedHead) {
    return {
      ok: false,
      error: `the PR head moved from ${String(expectedHead).slice(0, 7)} to ${String(headAfter || "unknown").slice(0, 7)} while its files were read`,
    };
  }
  const files = [];
  for (const f of entries || []) {
    if (typeof f?.filename !== "string" || !f.filename) {
      return { ok: false, error: "GitHub returned a file entry without a name" };
    }
    files.push(f.filename);
    if (typeof f.previous_filename === "string" && f.previous_filename) files.push(f.previous_filename);
  }
  const count = (entries || []).length;
  if (Number.isFinite(expectedCount) && expectedCount > count) {
    return { ok: false, error: `GitHub listed ${count} of the PR's ${expectedCount} changed files` };
  }
  return { ok: true, files };
}

const CI_PASS = new Set(["success", "neutral"]);
const CI_SKIP = new Set(["skipped"]);

// Decide whether CI lets an automatic approval through. Fails closed: an
// unreadable lookup, a commit with no checks, anything still running, and
// anything that did not pass all hold the approval. Skipped checks do not
// block on their own, but they are returned so the reviewer can tell when the
// one check that would have exercised the change never ran.
function ciGate(result) {
  if (!result?.ok) {
    return { ok: false, reason: `could not read CI for this commit (${result?.error || "lookup failed"})`, passed: [], skipped: [] };
  }
  const passed = [], skipped = [], pending = [], failed = [];
  for (const c of result.checks || []) {
    if (c.status !== "completed") pending.push(c.name);
    else if (CI_PASS.has(c.conclusion)) passed.push(c.name);
    else if (CI_SKIP.has(c.conclusion)) skipped.push(c.name);
    else failed.push(`${c.name} (${c.conclusion || "unknown"})`);
  }
  const list = (xs) => xs.slice(0, 5).join(", ") + (xs.length > 5 ? `, +${xs.length - 5} more` : "");
  let reason = null;
  if (failed.length) reason = `CI did not pass on this commit: ${list(failed)}`;
  else if (pending.length) reason = `CI is still running on this commit: ${list(pending)}`;
  else if (!passed.length) reason = "no CI check passed on this commit, so nothing verified the change";
  return { ok: !reason, reason, passed, skipped, pending, failed };
}

module.exports = {
  parsePrUrl,
  fetchCiChecks,
  ciGate,
  fetchChangedFiles,
  changedFilesFromEntries,
  fetchPrMetadata,
  notOpenError,
  isTestPath,
  classifyDiffFiles,
  classifyTriviality,
  findMatchingTests,
  getSelfLogin,
  fetchPrState,
  fetchResumeSignals,
  fetchApprovalSignals,
  assessResumability,
  resumeGate,
  fetchOwnPostsSince,
  outcomeFromOwnPosts,
  hasOwnReviewOnSha,
};
