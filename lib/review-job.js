const path = require("node:path");
const os = require("node:os");
const {
  fetchPrMetadata,
  findMatchingTests,
  getSelfLogin,
  hasOwnReviewOnSha,
  fetchOwnPostsSince,
  outcomeFromOwnPosts,
  fetchCiChecks,
  ciGate,
  fetchChangedFiles,
} = require("./github");
const { ensureRepo, fetchPrHead, addWorktree, removeWorktree, pinAgentConfigToBase, diffFingerprint } = require("./git-ops");
const { sensitivePathGate } = require("./sensitive-paths");
const { approvalBlock, workingTreeBlock, reviewOutputBlock, untrustedInputBlock } = require("./review-prompt");
const { loadProjectRules, describeProjectRules, projectRulesBlock } = require("./project-rules");
const { reviewFilePath, clearReviewFile, finalizeReview } = require("./post-review");
const { getProvider, getProviderVersion, homeMismatch, providerHomeId } = require("./providers");
const { resolveReviewSkill, skillHash } = require("./skill-resolver");
const { withRepoLock, repoLockBusy } = require("./repo-lock");

// Parse the "APPROVAL: <verb> — score=<N>, hits=[<codes>], reducers=[<codes>], verified-by=[<evidence>]"
// line the smart-gate prompt asks the model to emit. Returns null if absent
// or unparseable.
function parseApprovalRubric(finalText) {
  if (typeof finalText !== "string") return null;
  const m = finalText.match(
    /APPROVAL:\s*(approve|comment)\s*[—-]\s*score=(-?\d+)(?:,\s*hits=\[([^\]]*)\])?(?:,\s*reducers=\[([^\]]*)\])?(?:,\s*verified-by=\[([^\]]*)\])?/i,
  );
  if (!m) return null;
  const split = (s) =>
    (s || "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  return {
    verb: m[1].toLowerCase(),
    score: parseInt(m[2], 10),
    hits: split(m[3]),
    reducers: split(m[4]),
    verifiedBy: split(m[5]),
  };
}

// An automatic approval needs CI on the reviewed commit to have passed. Reading
// the diff is not verification, and the reviewer used to approve on the
// author's word while the check that exercises the change had been skipped.
// When CI does not clear, the run still reviews and comments; it just cannot
// approve. Mutates `approval` and returns the reason it was withheld, or null.
async function applyCiGate(approval, { prUrl, sha, log }) {
  if (!approval.autoApprove) return null;
  const gate = ciGate(await fetchCiChecks(prUrl, sha));
  approval.ci = { passed: gate.passed, skipped: gate.skipped };
  if (gate.ok) {
    log(`CI passed on ${String(sha).slice(0, 7)} (${gate.passed.length} check(s)${gate.skipped.length ? `, ${gate.skipped.length} skipped` : ""}).`);
    return null;
  }
  approval.autoApprove = false;
  approval.withheld = gate.reason;
  log(`Approval withheld: ${gate.reason}. This run can comment, not approve.`);
  return gate.reason;
}

// A PR that changes CI, migrations, infrastructure, agent instructions or
// package-manager config cannot be approved automatically, whatever the review
// finds: those files change what verifies the code, so the review cannot vouch
// for them. Same effect as the CI gate: the run reviews and comments, it just
// cannot approve. Runs whenever auto-approve is configured, even if CI already
// withheld the approval, so the matched paths are always on record. Fails
// closed when the changed-file list cannot be read in full. There is no
// override here; a person can still approve through the forced-approval route.
async function applySensitivePathGate(approval, {
  job,
  prUrl,
  sha,
  expectedCount = null,
  extraPatterns = [],
  configured,
  log,
  listFiles = fetchChangedFiles,
}) {
  if (!configured) return null;
  const listing = await listFiles(prUrl, { expectedCount, expectedHead: sha || null });
  const gate = sensitivePathGate(listing, extraPatterns);
  const record = {
    sha: sha || null,
    matched: gate.matched,
    error: gate.error,
    reason: gate.reason,
    checkedAt: Date.now(),
  };
  if (job) job.sensitivePathGate = record;
  approval.sensitivePaths = gate.matched.map((m) => m.path);
  if (gate.ok) {
    log(`No sensitive paths changed (${listing.files.length} path(s) checked).`);
    return null;
  }
  approval.autoApprove = false;
  approval.withheld = approval.withheld ? `${approval.withheld}; ${gate.reason}` : gate.reason;
  log(`Approval withheld: ${gate.reason}. This run can comment, not approve.`);
  return gate.reason;
}

// Fingerprint the PR's diff in the shared clone. Called inside the repo lock
// after the worktree is made, so it never races another job's git commands.
// Best effort: a review never fails because its fingerprint could not be made;
// it is just left without one, and auto-resume then behaves as before.
async function recordDiffFingerprint(job, { repoPath, baseBranch, headRef, log }) {
  if (!headRef) {
    job.diffFingerprint = null;
    return null;
  }
  try {
    const fp = await diffFingerprint({ repoPath, baseRef: `origin/${baseBranch}`, headRef });
    job.diffFingerprint = { ...fp, at: Date.now() };
    return job.diffFingerprint;
  } catch (e) {
    job.diffFingerprint = null;
    log(`Could not fingerprint the PR's diff (${e.message}); auto-resume will follow up on any push.`);
    return null;
  }
}

/**
 * The current diff fingerprint of a PR, for auto-resume: fresh metadata, then
 * fetch and fingerprint in the shared clone under the repo lock. Throws when
 * it cannot be computed, and the caller then resumes as it did before.
 */
async function fingerprintCurrentPr(prUrl, { reposDir, fetchMeta = fetchPrMetadata } = {}) {
  const meta = await fetchMeta(prUrl);
  return withRepoLock(`${meta.owner}/${meta.repo}`, async () => {
    const repoPath = await ensureRepo({ owner: meta.owner, repo: meta.repo, reposDir });
    const headRef = await fetchPrHead({ repoPath, prNumber: meta.number, headSha: meta.headRefOid });
    if (!headRef) throw new Error("could not fetch the PR head");
    return diffFingerprint({ repoPath, baseRef: `origin/${meta.baseRefName}`, headRef });
  });
}

/**
 * Settle a job's outcome against GitHub once the Claude run is over.
 *
 * The Bash sniffer gives us something to show live, but it is a guess. GitHub is
 * the record of what was actually posted, so it wins whenever we can reach it.
 * If we can't reach it, we keep the guess but mark the result unverified rather
 * than asserting "nothing was posted" — which is what the UI used to claim any
 * time the sniffer missed a posting form.
 */
async function settleOutcome(job, helpers, { since, log }) {
  const guessed = job.outcome || null;
  let posts;
  try {
    posts = await fetchOwnPostsSince(job.prUrl, since);
  } catch (e) {
    posts = { checked: false, reason: e.message };
  }
  const verified = outcomeFromOwnPosts(posts);

  if (!verified) {
    // Couldn't ask GitHub. Keep whatever we saw, and be honest about it.
    job.outcome = guessed || "no_new_findings";
    job.outcomeVerified = false;
    helpers.emit({
      kind: "outcome_detected",
      outcome: job.outcome,
      verified: false,
      detail: posts?.reason ? `couldn't confirm with GitHub: ${posts.reason}` : "couldn't confirm with GitHub",
    });
    log(`Outcome ${job.outcome} (unconfirmed — ${posts?.reason || "GitHub lookup failed"}).`);
    return;
  }

  job.outcome = verified;
  job.outcomeVerified = true;
  const found = [];
  if (posts.reviews?.length) found.push(`${posts.reviews.length} review(s): ${posts.reviews.join(", ")}`);
  if (posts.comments) found.push(`${posts.comments} PR comment(s)`);
  if (posts.inline) found.push(`${posts.inline} inline comment(s)`);
  helpers.emit({ kind: "outcome_detected", outcome: verified, verified: true, detail: found.join(" · ") || "nothing posted" });

  if (guessed && guessed !== verified) {
    log(`Outcome corrected: saw \`${guessed}\` in the commands, GitHub says ${verified} (${found.join(" · ") || "nothing posted"}).`);
  } else if (verified === "no_new_findings") {
    log("Confirmed with GitHub: nothing was posted on this PR during the run.");
  } else {
    log(`Confirmed with GitHub: ${found.join(" · ")}.`);
  }
}

// Optimistic, live outcome guess from the Bash commands Claude runs, so the UI
// can show a verdict the moment it posts rather than at the end of the run.
// Deliberately a guess: settleOutcome() reconciles it with GitHub before
// the job finishes, because this can both miss a post and count one that failed.
function detectOutcomeFromBashCommand(cmd) {
  if (typeof cmd !== "string") return null;
  // Only `gh` as a command of its own: at the start, or after && ; | or a
  // newline. `grep "gh pr comment" lib` mentions one and posts nothing.
  // It may sit behind `VAR=x`, `env`, `sudo`, a path, `bash -c "..."`, `then`,
  // and carry `-R owner/repo` before the subcommand.
  const GH = String.raw`(?:^|[;&|\n(\`{]|\b(?:then|do|else|sudo|time|exec|command|xargs|env)\s|\b(?:ba|z)?sh\s+-l?c\s+['"])\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?gh\s+(?:(?:-R|--repo)[=\s]\S+\s+)?`;
  // `gh pr review` with a long OR short verb flag (-a/-c/-r are easy to miss).
  const reviewMatch = cmd.match(new RegExp(GH + String.raw`pr\s+review\b[\s\S]*?(--(?:approve|comment|request-changes)|\s-(?:a|c|r)\b)`));
  if (reviewMatch) {
    const flag = reviewMatch[1].trim();
    if (flag === "--approve" || flag === "-a") return "approved";
    if (flag === "--request-changes" || flag === "-r") return "changes_requested";
    return "commented";
  }
  // Plain `gh pr comment`, and the REST forms of both.
  if (new RegExp(GH + String.raw`pr\s+comment\b`).test(cmd)) return "commented";
  // A `gh api` call is a write only when it sends something. The review prompt
  // itself tells the agent to READ `.../pulls/N/comments`, and counting that
  // read as a post made PR Snooze throw the finished review away.
  // Judged one step at a time: a read of the comments chained to a GraphQL
  // query with `-f query=...` is two reads.
  const sends = (step) =>
    /(?:^|\s)(?:-X|--method)[=\s]*(?:POST|PUT|PATCH|DELETE)\b/i.test(step) ||
    (!/(?:^|\s)(?:-X|--method)[=\s]*GET\b/i.test(step) &&
      /(?:^|\s)(?:-[fF]\S*|--field|--raw-field|--input)(?:[=\s]|$)/.test(step));
  let found = null;
  for (const step of cmd.split(/\n|;|&&|\|\|/)) {
    if (!sends(step)) continue;
    if (new RegExp(GH + String.raw`api\b[\s\S]*\/pulls\/\d+\/reviews\b`).test(step)) {
      if (/event=APPROVE\b/.test(step)) return "approved";
      if (/event=REQUEST_CHANGES\b/.test(step)) return "changes_requested";
      found = "commented";
    } else if (new RegExp(GH + String.raw`api\b[\s\S]*\/(issues|pulls)\/\d+\/comments\b`).test(step)) {
      found = "commented";
    }
  }
  return found;
}

// The gates above looked at the commit the PR metadata named. If the worktree
// ended up on another commit (a force-push between the lookup and the fetch, or
// a head that could not be fetched), nothing checked the commit that is about
// to be reviewed, so this run cannot approve.
function holdApprovalOffHead(approval, { atPrHead, checkoutSha, expectedSha, log }) {
  if (!approval.autoApprove) return null;
  let reason = null;
  if (!atPrHead) reason = "the PR head could not be fetched, so the review did not run on the PR's code";
  else if (checkoutSha && expectedSha && checkoutSha !== expectedSha) {
    reason = `the PR head moved from ${expectedSha.slice(0, 7)} to ${checkoutSha.slice(0, 7)} before the review started, so CI and the changed paths were checked on a different commit`;
  }
  if (!reason) return null;
  approval.autoApprove = false;
  approval.withheld = approval.withheld ? `${approval.withheld}; ${reason}` : reason;
  log(`Approval withheld: ${reason}. This run can comment, not approve.`);
  return reason;
}

function tildify(p) {
  const home = os.homedir();
  return p && p.startsWith(home) ? "~" + p.slice(home.length) : p;
}

function resolveJobProvider(job, config) {
  // New jobs are stamped with a provider before they enter the queue. A saved
  // job without one therefore predates provider support and its session id is
  // a Claude session id. Never reinterpret that legacy data through today's
  // default provider.
  const id = job.provider || "claude";
  let provider = config.providers instanceof Map ? config.providers.get(id) : null;
  if (!provider) {
    const env = { ...process.env };
    if (config.claudeBin) env.CLAUDE_BIN = config.claudeBin;
    if (config.codexBin) env.CODEX_BIN = config.codexBin;
    if (config.codexModel) env.CODEX_MODEL = config.codexModel;
    if (config.claudeModel) env.CLAUDE_MODEL = config.claudeModel;
    provider = getProvider(id, { env });
  }
  if (!provider) {
    const err = new Error(`unsupported review provider: ${id}`);
    err.code = "UNSUPPORTED_PROVIDER";
    throw err;
  }
  job.provider = provider.id;
  return provider;
}

// What a review ran under, persisted on the job: which CLI and version, which
// model, which skill text (by hash), whether the host's personal layer was on,
// and how the CLI was isolated from the host's own setup. "Why did this host
// review it differently" is answered from this, not from memory.
//
// Provider-neutral: the isolation flags and known gaps come from the provider
// definition. `model` is filled in after the run with the model the run
// reported, falling back to the configured one; null means nobody said.
async function recordReviewSetup(job, helpers, { provider, skill, includePersonal = false, resumed = false }) {
  const describe = (s) => (s ? {
    name: s.name,
    source: s.source,
    path: tildify(s.path),
    ref: s.ref || null,
    sha256: skillHash(s),
  } : null);
  const previous = job.reviewSetup || null;
  const setup = {
    provider: provider.id,
    cliVersion: await getProviderVersion(provider),
    modelRequested: job.modelOverride || provider.model || null,
    model: null,
    // A resume continues the original conversation, so the skill it runs under
    // is the one the first pass recorded (null for a job from before records).
    skill: resumed ? previous?.skill || null : describe(skill),
    personalSkill: resumed
      ? previous?.personalSkill || null
      : {
          enabled: !!includePersonal,
          used: !!skill && (skill.source === "user" || !!skill.subordinate),
          layer: skill?.source === "user" ? describe(skill) : describe(skill?.subordinate),
        },
    // Whether the run used a separate CLI home (CODEX_REVIEW_HOME). A flag,
    // never the folder's path.
    separateHome: !!provider.home,
    isolation: {
      args: [...(provider.isolation?.args || [])],
      env: [...(provider.isolation?.env || [])],
      // A provider with a home setting reports what that home really leaves
      // open; otherwise its fixed known gaps.
      gaps: provider.homeGaps
        ? [...provider.homeGaps(provider.home)]
        : [...(provider.isolation?.gaps || [])],
    },
    resumed,
    recordedAt: Date.now(),
  };
  job.reviewSetup = setup;
  helpers.emit({ kind: "review_setup", setup });
  return setup;
}

function finishReviewSetup(job) {
  if (job.reviewSetup) job.reviewSetup.model = job.model || job.reviewSetup.modelRequested || null;
}

// How long a kill waits for the agent to stop by itself before it is forced.
const KILL_GRACE_MS = 10_000;

function runProviderProcess({ provider, job, helpers, options, log, timeoutMs = 0 }) {
  return new Promise((resolve, reject) => {
    const ee = provider.run({ ...options, bin: provider.bin, model: job.modelOverride || provider.model, home: provider.home || null });
    job.agentPid = ee.pid || null;
    // Keep the old field populated for restored jobs and older clients. New
    // code uses agentPid and provider.
    job.claudePid = ee.pid || null;
    helpers.emit({
      kind: provider.id === "claude" ? "claude_started" : "agent_started",
      provider: provider.id,
      pid: ee.pid || null,
    });
    let lastResult = null;
    // Every command the agent ran, so PR Snooze's code can check a proof line or
    // a verified-by entry against what really happened in this run, and any
    // GitHub write it made despite being told not to.
    const toolCommands = [];
    const agentWrites = [];
    // The provider's own last words. When it exits non-zero its stderr is very
    // often empty and the real reason arrived as an event instead.
    let lastText = "";

    // SIGTERM, then SIGKILL if the process group is still there. A CLI stuck
    // in a child process ignores the first one.
    let forceTimer = null;
    // The exit event waits for the agent's output pipe to close, and a process
    // the agent started can hold that pipe open after the agent is dead. The
    // queue slot is freed anyway.
    let done = false;
    let giveUpTimer = null;
    const stop = () => {
      if (forceTimer) return;
      try { ee.kill("SIGTERM"); } catch {}
      forceTimer = setTimeout(() => {
        try { ee.kill("SIGKILL"); } catch {}
        giveUpTimer = setTimeout(() => {
          if (done) return;
          done = true;
          settle();
          job.agentPid = null;
          job.claudePid = null;
          const err = new Error(`${provider.label} was stopped and did not exit. Nothing was posted.`);
          err.code = timedOut ? "REVIEW_TIMEOUT" : "AGENT_DID_NOT_EXIT";
          reject(err);
        }, KILL_GRACE_MS);
        giveUpTimer.unref?.();
      }, KILL_GRACE_MS);
      forceTimer.unref?.();
    };
    const onAbort = () => {
      log(`Cancellation requested, sending SIGTERM to ${provider.label}`);
      stop();
    };
    helpers.signal?.addEventListener("abort", onAbort, { once: true });
    // A review that never ends holds its queue slot forever; with one review at
    // a time that stops the whole instance.
    let timedOut = false;
    const deadline = timeoutMs > 0
      ? setTimeout(() => {
          // Already being cancelled: it ends as a cancel, not as a timeout.
          if (helpers.signal?.aborted) return;
          timedOut = true;
          log(`${provider.label} has run for ${Math.round(timeoutMs / 60_000)} minutes, the limit for one review. Stopping it.`);
          stop();
        }, timeoutMs)
      : null;
    deadline?.unref?.();
    const settle = () => {
      helpers.signal?.removeEventListener("abort", onAbort);
      if (deadline) clearTimeout(deadline);
      if (forceTimer) clearTimeout(forceTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
    };

    ee.on("event", (event) => {
      if (event.kind === "result") lastResult = event;
      if (event.kind === "assistant_text" && event.text) lastText = event.text;
      if (event.kind === "system" && event.model) job.model = event.model;
      if (event.kind === "tool_use" && event.tool === "Bash") {
        const command = event.full?.command || event.summary || "";
        toolCommands.push(String(command));
        const outcome = detectOutcomeFromBashCommand(command);
        if (outcome) {
          agentWrites.push(String(command).slice(0, 240));
          job.outcome = outcome;
          helpers.emit({ kind: "outcome_detected", outcome });
        }
      }
      helpers.emit(event);
    });
    ee.on("error", (error) => {
      settle();
      reject(new Error(`${provider.label} spawn error: ${error.message}`));
    });
    ee.on("exit", ({ code, signal, stderrTail }) => {
      if (done) return;
      done = true;
      settle();
      job.agentPid = null;
      job.claudePid = null;
      if (timedOut) {
        const err = new Error(`${provider.label} was stopped after ${Math.round(timeoutMs / 60_000)} minutes, the limit for one review (REVIEW_TIMEOUT_MINUTES). Nothing was posted.`);
        err.code = "REVIEW_TIMEOUT";
        return reject(err);
      }
      if (code === 0) return resolve({ result: lastResult, toolCommands, agentWrites });
      // Report the cause, not just the exit code. A review that died on
      // "Failed to authenticate: OAuth session expired and could not be
      // refreshed" used to surface as "Last stderr: (empty)", which tells the
      // host nothing they can act on: the provider had said exactly what was
      // wrong, on a channel this message ignored.
      const reported =
        (typeof lastResult?.result === "string" && lastResult.result.trim()) ||
        lastText.trim() ||
        "";
      const detail = reported
        ? `${reported}\nLast stderr:\n${stderrTail || "(empty)"}`
        : `Last stderr:\n${stderrTail || "(empty)"}`;
      const err = new Error(
        `${provider.label} exited with code=${code} signal=${signal || "none"}.\n${detail}`,
      );
      // Keep the original Claude error code stable for clients and saved logs.
      err.code = provider.id === "claude" ? "CLAUDE_NONZERO" : "PROVIDER_NONZERO";
      reject(err);
    });
  });
}

// The project's own rules, read from the base for this run and recorded on the
// job. A failure to read them is logged, never fatal: the review still runs,
// and the job shows that no rules were included.
async function loadRulesForRun(job, helpers, { repoPath, meta, log }) {
  const ref = `origin/${meta.baseRefName}`;
  let rules;
  try {
    rules = await loadProjectRules({
      repoPath,
      ref,
      changedPaths: (meta.fileBreakdown || []).map((f) => f.path),
    });
  } catch (e) {
    log(`Could not read the project's rule files from ${ref}: ${e.message}`);
    rules = { ref, budgetBytes: 0, usedBytes: 0, files: [], omitted: [{ path: "the base branch", bytes: 0, reason: `could not be read: ${e.message}` }] };
  }
  job.projectRules = describeProjectRules(rules);
  helpers.emit({ kind: "project_rules", ...job.projectRules });
  if (rules.files.length) {
    log(`Project rules from ${ref}: ${rules.files.map((f) => f.path).join(", ")}${rules.omitted.length ? ` (left out: ${rules.omitted.map((o) => o.path).join(", ")})` : ""}.`);
  } else if (rules.omitted.length) {
    log(`Project rule files left out: ${rules.omitted.map((o) => `${o.path} (${o.reason})`).join(", ")}.`);
  }
  return rules;
}

/**
 * Orchestrate one PR review.
 *
 * job:    { id, prUrl, createdAt, ... }
 * helpers: { emit(event), signal }
 * config: { reposDir, worktreesDir, claudeBin, keepWorktreeOnSuccess }
 */
async function runReviewJob(job, helpers, config) {
  const log = (msg, extra = {}) => helpers.emit({ kind: "log", message: msg, ...extra });
  const provider = resolveJobProvider(job, config);

  // 1. Resolve PR metadata
  helpers.emit({ kind: "phase", phase: "resolving" });
  log(`Looking up PR ${job.prUrl}`);
  const meta = await fetchPrMetadata(job.prUrl);
  job.prMeta = meta;
  helpers.emit({
    kind: "pr_meta",
    title: meta.title,
    number: meta.number,
    nameWithOwner: meta.nameWithOwner,
    headRefOid: meta.headRefOid,
    baseRefName: meta.baseRefName,
    headRefName: meta.headRefName,
    authorLogin: meta.authorLogin,
    isDraft: meta.isDraft,
    url: meta.url,
    additions: meta.additions,
    deletions: meta.deletions,
    changedFiles: meta.changedFiles,
    prodAdditions: meta.prodAdditions,
    prodDeletions: meta.prodDeletions,
    prodFiles: meta.prodFiles,
    testAdditions: meta.testAdditions,
    testDeletions: meta.testDeletions,
    testFiles: meta.testFiles,
  });
  log(
    `PR #${meta.number} "${meta.title}" — base=${meta.baseRefName}, head=${meta.headRefName} ` +
      `(+${meta.additions}/-${meta.deletions}, ${meta.changedFiles} files; ` +
      `prod +${meta.prodAdditions}/-${meta.prodDeletions} in ${meta.prodFiles}, ` +
      `tests +${meta.testAdditions}/-${meta.testDeletions} in ${meta.testFiles})`,
  );

  // Cheap pre-flight skip: if our own gh identity already reviewed this exact
  // commit SHA, refuse to re-review. Saves an entire Claude run on no-ops
  // (e.g., a colleague resubmitting a stale URL).
  if (config.skipIfAlreadyReviewed !== false) {
    const selfLogin = await getSelfLogin();
    if (selfLogin && hasOwnReviewOnSha(meta.reviews, meta.headRefOid, selfLogin)) {
      const existing = meta.reviews.find(
        (r) => r?.commit?.oid === meta.headRefOid && r?.author?.login === selfLogin,
      );
      helpers.emit({
        kind: "skipped",
        reason: "already_reviewed_by_self",
        detail: `@${selfLogin} already posted a ${existing?.state?.toLowerCase() || "review"} on commit ${meta.headRefOid.slice(0, 7)}`,
        outcome: existing?.state === "APPROVED" ? "approved" : existing?.state === "CHANGES_REQUESTED" ? "changes_requested" : "commented",
      });
      log(`Skipped — already reviewed by @${selfLogin} on this commit.`);
      job.skipped = true;
      job.outcome = existing?.state === "APPROVED" ? "approved" : "commented";
      return;
    }
  }

  if (meta.triviality) {
    log(`Triviality hint: this PR looks ${meta.triviality.kind}-only — reviewer will keep it terse.`);
  }
  if (meta.isDraft) {
    log(`Note: PR is marked as DRAFT — reviewing anyway (you submitted it).`);
  }

  // Auto-approval is now purely a config toggle. Findings + criticality (in
  // the model prompt) decide the final call. Stats still emitted so the UI
  // can show the prod/test breakdown for context.
  const matchedTests = findMatchingTests(meta.fileBreakdown);
  const approval = {
    autoApprove: !!config.autoApprove,
    matchedTests,
    stats: {
      additions: meta.additions,
      deletions: meta.deletions,
      changedFiles: meta.changedFiles,
      prodAdditions: meta.prodAdditions,
      prodDeletions: meta.prodDeletions,
      prodFiles: meta.prodFiles,
      testAdditions: meta.testAdditions,
      testDeletions: meta.testDeletions,
      testFiles: meta.testFiles,
    },
  };
  await applyCiGate(approval, { prUrl: job.prUrl, sha: meta.headRefOid, log });
  await applySensitivePathGate(approval, {
    job,
    prUrl: job.prUrl,
    sha: meta.headRefOid,
    expectedCount: meta.changedFiles,
    extraPatterns: config.sensitivePathPatterns || [],
    configured: !!config.autoApprove,
    log,
  });
  const approvalReason = approval.autoApprove
    ? "eligible — final call delegated to reviewer based on findings, criticality and CI"
    : approval.withheld
      ? `approval withheld — ${approval.withheld}`
      : "auto-approve disabled in config";
  helpers.emit({
    kind: "approval_policy",
    autoApprove: approval.autoApprove,
    reason: approvalReason,
    stats: approval.stats,
    matchedTests,
    sensitivePaths: job.sensitivePathGate || null,
  });

  // 2 + 3. Sync the repo and create the worktree — serialized PER REPO so
  // concurrent reviews of the same repo never race on the shared `.git`.
  // Different repos run this in parallel; same-repo reviews take turns for
  // just this ~10s of git plumbing, then their reviews run concurrently.
  const repoKey = `${meta.owner}/${meta.repo}`;
  if (repoLockBusy(repoKey)) {
    log(`Another review of ${repoKey} is preparing the repo — waiting my turn…`);
  }
  const worktreePath = path.resolve(config.worktreesDir, job.id);
  let checkout = { sha: null, ref: null };
  let atPrHead = false;
  let basePinned = [];
  const repoPath = await withRepoLock(repoKey, async () => {
    helpers.emit({ kind: "phase", phase: "syncing_repo" });
    const rp = await ensureRepo({
      owner: meta.owner,
      repo: meta.repo,
      reposDir: config.reposDir,
      onLog: (m) => log(m),
    });
    await provider.prepareWorkspace(rp, { onLog: (m) => log(m) });

    helpers.emit({ kind: "phase", phase: "creating_worktree" });
    // Put the worktree on the PR head, not the base branch: the reviewer reads
    // whole files, and the review's file:line links point at the head SHA, so
    // reading the pre-change file would quote lines that don't line up. Doing
    // the fetch and the checkout here also keeps them out of claude's hands —
    // the reviewed repo's own permission rules can refuse a `git checkout`
    // outright, and a headless run has no one to approve it.
    const headRef = await fetchPrHead({
      repoPath: rp,
      prNumber: meta.number,
      headSha: meta.headRefOid,
      onLog: (m) => log(m),
    });
    atPrHead = !!headRef;
    checkout = await addWorktree({
      repoPath: rp,
      worktreePath,
      baseBranch: meta.baseRefName,
      ref: headRef,
      onLog: (m) => log(m),
    });
    if (atPrHead) basePinned = await pinAgentConfigToBase({ worktreePath, baseRef: `origin/${meta.baseRefName}`, onLog: (m) => log(m) });
    await recordDiffFingerprint(job, { repoPath: rp, baseBranch: meta.baseRefName, headRef, log });
    return rp;
  });
  job.repoPath = repoPath;
  job.worktreePath = worktreePath;
  log(
    atPrHead
      ? `Worktree is at ${(checkout.sha || meta.headRefOid || "").slice(0, 8)} — the PR head.`
      : `Worktree is at the base branch ${meta.baseRefName} — the PR head couldn't be fetched, so file contents are pre-change.`,
  );
  helpers.emit({
    kind: "worktree_ready",
    path: worktreePath,
    sha: checkout.sha,
    atPrHead,
  });
  holdApprovalOffHead(approval, { atPrHead, checkoutSha: checkout.sha, expectedSha: meta.headRefOid, log });

  // 4. Resolve the project's review skill (so we can inline its body into
  //    the prompt — skills with `disable-model-invocation: true` can't be
  //    dispatched by the model via the Skill tool).
  // Read the project skill from the base branch, not the worktree: the worktree
  // is the PR's own code now, and the review playbook is not the PR's to edit.
  const includePersonal = !!config.usePersonalReviewSkill;
  const { skill, attempted } = await resolveReviewSkill(worktreePath, {
    repoPath,
    baseRef: `origin/${meta.baseRefName}`,
    onLog: (m) => log(m),
    provider,
    includePersonal,
  });
  if (skill) {
    // The subordinate layer is recorded too. Which rules a review actually ran
    // under is the first question asked about a review anyone disagrees with,
    // and "the project's skill, plus this host's own underneath it" is a
    // different answer from "the project's skill".
    const subordinate = skill.subordinate
      ? {
          name: skill.subordinate.name,
          path: skill.subordinate.path,
          pathDisplay: tildify(skill.subordinate.path),
          source: skill.subordinate.source,
        }
      : null;
    job.skill = { name: skill.name, path: skill.path, source: skill.source, subordinate };
    helpers.emit({
      kind: "skill_resolved",
      name: skill.name,
      path: skill.path,
      pathDisplay: tildify(skill.path),
      source: skill.source, // "project" | "user" | "bundled"
      ref: skill.ref || null, // the git ref a project skill was read from
      bodyLength: skill.body.length,
      subordinate,
    });
    const sourceWord =
      skill.source === "project"
        ? "project"
        : skill.source === "user"
          ? "user-level"
          : "bundled";
    log(
      `Using ${sourceWord} review skill: ${skill.name} (${tildify(skill.path)}${skill.ref ? ` @ ${skill.ref}` : ""})`,
    );
  } else {
    // Only reached if even the bundled skill is missing (corrupted install).
    helpers.emit({
      kind: "skill_missing",
      attempted: attempted.map((p) => tildify(p)),
    });
    log(`No review skill found anywhere (including bundled fallback) — running a generic review.`);
  }

  if (job.reviewIntent) log(`Owner's review focus: ${job.reviewIntent}`);

  const projectRules = await loadRulesForRun(job, helpers, { repoPath, meta, log });
  const reviewFile = reviewFilePath(config.worktreesDir, job.id);
  await clearReviewFile(reviewFile);

  // The session this run creates lives in the provider's home. A resume must
  // find it there, so remember which home this was (a hash, not the path).
  job.providerHome = providerHomeId(provider);
  await recordReviewSetup(job, helpers, { provider, skill, includePersonal });

  // 5. Spawn the selected provider in the worktree and stream normalized events.
  helpers.emit({ kind: "phase", phase: "reviewing" });
  const runStartedAt = Date.now();
  log(`Starting ${provider.label} in ${worktreePath}`);
  const result = await runProviderProcess({
    provider,
    job,
    helpers,
    log,
    timeoutMs: config.reviewTimeoutMs || 0,
    options: {
      prUrl: meta.url,
      skill,
      approval,
      headSha: meta.headRefOid,
      headRepoOwner: meta.headRepoOwner,
      headRepoName: meta.headRepoName,
      triviality: meta.triviality,
      confidenceThreshold: config.confidenceThreshold,
      cwd: worktreePath,
      checkedOutSha: checkout.sha,
      atPrHead,
      baseBranch: meta.baseRefName,
      reviewIntent: job.reviewIntent || null,
      reviewFile,
      projectRules,
      basePinned,
    },
  });

  // The agent wrote its review to a file. PR Snooze's code checks it against
  // the reviewed commit and posts it, on the commit that was reviewed.
  helpers.emit({ kind: "phase", phase: "posting" });
  const finalized = await finalizeReview(job, helpers, {
    meta,
    reviewFile,
    // On the base-branch fallback the checkout is not the PR's commit.
    reviewedSha: (atPrHead && checkout.sha) || meta.headRefOid,
    repoPath,
    approval,
    run: result,
    ruleFiles: projectRules.files,
    rulesLeftOut: projectRules.omitted.filter((o) => o.reason !== "empty"),
    runStartedAt,
  });

  // Reconcile the outcome with GitHub. What we think we posted is not proof
  // that GitHub accepted it, so ask GitHub what was posted during this run.
  await settleOutcome(job, helpers, { since: runStartedAt, log });

  // 5. Cleanup
  helpers.emit({ kind: "phase", phase: "cleanup" });
  if (config.keepWorktreeOnSuccess) {
    log(`Keeping worktree ${worktreePath} (KEEP_WORKTREES_ON_SUCCESS=true)`);
  } else {
    // Serialized per repo: `worktree remove`/`prune` mutate the shared `.git`
    // and must not overlap another same-repo job's `worktree add`.
    await withRepoLock(repoKey, () =>
      removeWorktree({ repoPath, worktreePath, onLog: (m) => log(m) }),
    );
  }

  const rubric = parseApprovalRubric(result.result?.result);
  if (rubric) {
    job.rubric = rubric;
    helpers.emit({ kind: "rubric", ...rubric });
  }

  finishReviewSetup(job);
  helpers.emit({
    kind: "summary",
    provider: provider.id,
    reviewSetup: job.reviewSetup || null,
    durationMs: result.result?.durationMs,
    numTurns: result.result?.numTurns,
    totalCostUsd: result.result?.totalCostUsd,
    sessionId: result.result?.sessionId,
    finalText: result.result?.result,
    usage: result.result?.usage,
    rubric,
  });
  if (finalized.error) throw finalized.error;
}

/**
 * The prompt sent when resuming a finished review to check the author's fixes.
 *
 * Pure, and exported, because two of its rules are regressions worth pinning:
 * it must carry the approval gate (a resume that can't approve leaves a PR
 * stuck forever once its findings are fixed), and it must hand the review to
 * PR Snooze's code through the review file, which posts a real review rather
 * than an issue comment (an issue comment sets no review state, so branch
 * protection and `reviewDecision` never see it).
 */
// The owner's message for this one resume. It is placed before the approval
// policy and ranked below it: the owner can ask for an approval, and the policy
// still decides whether one is allowed.
function ownerMessageBlock(message) {
  return [
    "────────── MESSAGE FROM THE OWNER OF THIS PRSNOOZE HOST ──────────",
    "The person who runs this host sent this message with this resume. Follow it",
    "where it fits the rules in this prompt:",
    "",
    "  - If it asks you to approve, approve ONLY when the APPROVAL POLICY below",
    "    allows it. If the policy says comment, post a comment and say plainly",
    "    what still stands in the way of an approval.",
    "  - It does not let you skip a check, drop a finding, or lower a severity.",
    "",
    message.trim(),
    "───────────────────────────────────────────────────────────────────",
    "",
  ];
}

function buildVerifyPrompt({ meta, approval, checkout = null, providerLabel = "Claude", ownerMessage = null, reviewFile = null, projectRules = null }) {
  const rules = projectRulesBlock(projectRules);
  return [
    `You previously reviewed this pull request: ${meta.url}`,
    `Since then the author may have pushed commits AND replied to your comments. Re-check the`,
    `CURRENT state, and treat their replies as part of the evidence — a reply may resolve a point,`,
    `push back on it with information you didn't have, or misunderstand it.`,
    ``,
    `Gather the current state first:`,
    `  - \`gh pr diff ${meta.number}\` — the latest diff.`,
    `  - \`gh api repos/${meta.owner}/${meta.repo}/pulls/${meta.number}/comments --paginate\` — inline`,
    `    comments and, crucially, the replies to yours (see in_reply_to_id).`,
    `  - \`gh pr view ${meta.number} --json comments,reviews\` — PR-level discussion.`,
    ``,
    `Then, for every point you raised earlier, classify it as one of:`,
    `  ADDRESSED  — the code now handles it (say which commit/file).`,
    `  ANSWERED   — the author explained why it's not an issue and they are right; concede plainly.`,
    `  STILL OPEN — not fixed and the reply doesn't resolve it; say what remains, briefly.`,
    ``,
    `Report a concise follow-up covering only what changed in your assessment. Keep it short: do NOT`,
    `repeat your original review, and do NOT re-raise points you now consider ANSWERED.`,
    ``,
    `Write exactly ONE follow-up review to the review file below, with the verb the approval policy`,
    `below picks. Do not post it yourself: PR Snooze posts it as a real review (APPROVED or`,
    `COMMENTED), never a loose issue comment that no branch-protection rule can see. The findings`,
    `list holds only what is STILL OPEN plus anything new; verb none if there is nothing to say.`,
    ``,
    ...reviewOutputBlock({ reviewFile }),
    ``,
    ...untrustedInputBlock(),
    ``,
    ...(rules.length ? [...rules, ``] : []),
    ...(typeof ownerMessage === "string" && ownerMessage.trim() ? ownerMessageBlock(ownerMessage) : []),
    ...approvalBlock(approval),
    ``,
    // The worktree was rebuilt for this run, on the author's new head. Say so:
    // the resumed session remembers the OLD checkout, and the whole job is to
    // judge the new one.
    ...(checkout
      ? [
          ...workingTreeBlock({
            checkedOutSha: checkout.sha,
            atPrHead: checkout.atPrHead,
            baseBranch: meta.baseRefName,
            basePinned: checkout.basePinned || [],
          }),
          ``,
        ]
      : []),
    `${providerLabel} is running non-interactively without approval prompts. Execute the checks end to end.`,
  ].join("\n");
}

/**
 * Re-run a finished review to VALIDATE that the author addressed the comments,
 * by resuming the original provider session (not starting a fresh one). It
 * recreates the worktree at the same path and re-checks it out at the PR's
 * current head, which is the point of this run: the fixes we're verifying are
 * the commits the author pushed since the first pass.
 */
async function runVerifyJob(job, helpers, config) {
  const log = (msg, extra = {}) => helpers.emit({ kind: "log", message: msg, ...extra });
  const provider = resolveJobProvider(job, config);
  const sessionId = job.resumeSessionId || job.sessionId || job.summary?.sessionId;
  if (!sessionId) {
    const err = new Error(`no ${provider.label} session recorded, so this review cannot resume; run a fresh review instead.`);
    err.code = "NO_SESSION";
    throw err;
  }
  // The server refuses this before queueing; checked again here because the
  // setting can only be read for certain at run time.
  const homeChanged = homeMismatch(job, provider);
  if (homeChanged) {
    const err = new Error(homeChanged);
    err.code = "HOME_CHANGED";
    throw err;
  }

  helpers.emit({ kind: "phase", phase: "resolving" });
  const meta = await fetchPrMetadata(job.prUrl);
  job.prMeta = meta;
  helpers.emit({
    kind: "pr_meta",
    title: meta.title, number: meta.number, nameWithOwner: meta.nameWithOwner, headRefOid: meta.headRefOid,
    baseRefName: meta.baseRefName, headRefName: meta.headRefName, authorLogin: meta.authorLogin,
    isDraft: meta.isDraft, url: meta.url, additions: meta.additions, deletions: meta.deletions,
    changedFiles: meta.changedFiles, prodAdditions: meta.prodAdditions, prodDeletions: meta.prodDeletions,
    prodFiles: meta.prodFiles, testAdditions: meta.testAdditions, testDeletions: meta.testDeletions, testFiles: meta.testFiles,
  });
  log(`Verify fixes — resuming the original review of PR #${meta.number} to check if comments were addressed.`);

  // The resume gets the SAME approval gate as a first-pass review, in reReview
  // mode. Without it the resumed prompt had no rule for approve-vs-comment, so
  // a PR whose every finding had been fixed still came back as a plain comment:
  // the gate simply was not in the conversation.
  const matchedTests = findMatchingTests(meta.fileBreakdown);
  const approval = {
    autoApprove: !!config.autoApprove,
    matchedTests,
    reReview: true,
    stats: {
      additions: meta.additions,
      deletions: meta.deletions,
      changedFiles: meta.changedFiles,
      prodAdditions: meta.prodAdditions,
      prodDeletions: meta.prodDeletions,
      prodFiles: meta.prodFiles,
      testAdditions: meta.testAdditions,
      testDeletions: meta.testDeletions,
      testFiles: meta.testFiles,
    },
  };
  await applyCiGate(approval, { prUrl: job.prUrl, sha: meta.headRefOid, log });
  await applySensitivePathGate(approval, {
    job,
    prUrl: job.prUrl,
    sha: meta.headRefOid,
    expectedCount: meta.changedFiles,
    extraPatterns: config.sensitivePathPatterns || [],
    configured: !!config.autoApprove,
    log,
  });
  helpers.emit({
    kind: "approval_policy",
    autoApprove: approval.autoApprove,
    reason: approval.autoApprove
      ? "eligible — re-scored on the current head now that the author has pushed fixes"
      : approval.withheld
        ? `approval withheld — ${approval.withheld}`
        : "auto-approve disabled in config",
    stats: approval.stats,
    matchedTests,
    sensitivePaths: job.sensitivePathGate || null,
  });

  const repoKey = `${meta.owner}/${meta.repo}`;
  const worktreePath = path.resolve(config.worktreesDir, job.id); // SAME path as the original review
  let checkout = { sha: null, ref: null };
  let atPrHead = false;
  let basePinned = [];
  const repoPath = await withRepoLock(repoKey, async () => {
    helpers.emit({ kind: "phase", phase: "syncing_repo" });
    const rp = await ensureRepo({ owner: meta.owner, repo: meta.repo, reposDir: config.reposDir, onLog: (m) => log(m) });
    await provider.prepareWorkspace(rp, { onLog: (m) => log(m) });
    helpers.emit({ kind: "phase", phase: "creating_worktree" });
    await removeWorktree({ repoPath: rp, worktreePath, onLog: () => {} }).catch(() => {}); // clear any leftover
    // The head has moved since the first pass — that's the point of this run —
    // so re-fetch it and land the worktree on the fixes we're verifying.
    const headRef = await fetchPrHead({ repoPath: rp, prNumber: meta.number, headSha: meta.headRefOid, onLog: (m) => log(m) });
    atPrHead = !!headRef;
    checkout = await addWorktree({ repoPath: rp, worktreePath, baseBranch: meta.baseRefName, ref: headRef, onLog: (m) => log(m) });
    if (atPrHead) basePinned = await pinAgentConfigToBase({ worktreePath, baseRef: `origin/${meta.baseRefName}`, onLog: (m) => log(m) });
    await recordDiffFingerprint(job, { repoPath: rp, baseBranch: meta.baseRefName, headRef, log });
    return rp;
  });
  job.repoPath = repoPath;
  job.worktreePath = worktreePath;
  log(
    atPrHead
      ? `Worktree is at ${(checkout.sha || meta.headRefOid || "").slice(0, 8)} — the PR head.`
      : `Worktree is at the base branch ${meta.baseRefName} — the PR head couldn't be fetched, so file contents are pre-change.`,
  );
  helpers.emit({ kind: "worktree_ready", path: worktreePath, sha: checkout.sha, atPrHead });
  holdApprovalOffHead(approval, { atPrHead, checkoutSha: checkout.sha, expectedSha: meta.headRefOid, log });

  const projectRules = await loadRulesForRun(job, helpers, { repoPath, meta, log });
  const reviewFile = reviewFilePath(config.worktreesDir, job.id);
  await clearReviewFile(reviewFile);

  await recordReviewSetup(job, helpers, { provider, skill: null, resumed: true });

  helpers.emit({ kind: "phase", phase: "reviewing" });
  const runStartedAt = Date.now();
  log(`Resuming ${provider.label} session ${sessionId.slice(0, 8)} in ${worktreePath}`);
  const verifyPrompt = buildVerifyPrompt({
    meta,
    approval,
    checkout: { sha: checkout.sha, atPrHead, basePinned },
    providerLabel: provider.label,
    ownerMessage: job.ownerMessage || null,
    reviewFile,
    projectRules,
  });

  const result = await runProviderProcess({
    provider,
    job,
    helpers,
    log,
    timeoutMs: config.reviewTimeoutMs || 0,
    options: {
      prUrl: meta.url,
      cwd: worktreePath,
      resumeSessionId: sessionId,
      promptText: verifyPrompt,
    },
  });

  helpers.emit({ kind: "phase", phase: "posting" });
  const finalized = await finalizeReview(job, helpers, {
    meta,
    reviewFile,
    // On the base-branch fallback the checkout is not the PR's commit.
    reviewedSha: (atPrHead && checkout.sha) || meta.headRefOid,
    repoPath,
    approval,
    run: result,
    ruleFiles: projectRules.files,
    rulesLeftOut: projectRules.omitted.filter((o) => o.reason !== "empty"),
    runStartedAt,
  });

  await settleOutcome(job, helpers, { since: runStartedAt, log });

  helpers.emit({ kind: "phase", phase: "cleanup" });
  if (!config.keepWorktreeOnSuccess) {
    await withRepoLock(repoKey, () => removeWorktree({ repoPath, worktreePath, onLog: (m) => log(m) }));
  }
  const rubric = parseApprovalRubric(result.result?.result);
  if (rubric) {
    job.rubric = rubric;
    helpers.emit({ kind: "rubric", ...rubric });
  }

  finishReviewSetup(job);
  helpers.emit({
    kind: "summary",
    provider: provider.id,
    reviewSetup: job.reviewSetup || null,
    durationMs: result.result?.durationMs, numTurns: result.result?.numTurns,
    totalCostUsd: result.result?.totalCostUsd, sessionId: result.result?.sessionId, finalText: result.result?.result,
    usage: result.result?.usage,
    rubric,
  });
  job.mode = null; // back to normal for any future action
  job.ownerMessage = null; // used once, by the resume it came with
  if (finalized.error) throw finalized.error;
}

// detectOutcomeFromBashCommand is exported for its tests — the shapes it has to
// recognise are a regression list, not an implementation detail.
module.exports = {
  runReviewJob,
  runVerifyJob,
  applySensitivePathGate,
  recordDiffFingerprint,
  fingerprintCurrentPr,
  detectOutcomeFromBashCommand,
  buildVerifyPrompt,
  recordReviewSetup,
  resolveJobProvider,
  runProviderProcess,
  holdApprovalOffHead,
};
