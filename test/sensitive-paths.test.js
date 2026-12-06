"use strict";

// A PR that changes CI, ownership, migrations, containers, infrastructure,
// agent instructions or package-manager config is never approved
// automatically. These tests pin each default group, the fail-closed rule, and
// that the owner's settings can only add to the list.

const test = require("node:test");
const assert = require("node:assert");
const {
  DEFAULT_SENSITIVE_PATTERNS,
  matchSensitivePaths,
  normalizeExtraPatterns,
  sensitivePathGate,
} = require("../lib/sensitive-paths");
const { changedFilesFromEntries } = require("../lib/github");
const { applySensitivePathGate } = require("../lib/review-job");
const { normalizeSettings, publicSettings } = require("../lib/instance-settings");

const GROUPS = {
  ci: [
    ".github/workflows/ci.yml",
    ".github/actions/setup/action.yml",
    ".gitlab-ci.yml",
    "Jenkinsfile",
    "ci/Jenkinsfile.release",
    ".circleci/config.yml",
    "azure-pipelines.yml",
  ],
  ownership: ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"],
  migrations: ["db/migrations/0001_init.js", "migrations/2026_add_users.py", "schema/seed.sql"],
  containers: ["Dockerfile", "services/api/Dockerfile.prod", "dockerfile"],
  infra: ["infra/main.tf", "infra/prod.tfvars", "deploy/helm/values.yaml", "charts/api/Chart.yaml", "k8s/deployment.yaml"],
  agents: [
    "AGENTS.md",
    "CLAUDE.md",
    "GEMINI.md",
    "CONTRIBUTING.md",
    "packages/web/AGENTS.md",
    "skills/default-review/SKILL.md",
    ".claude/settings.json",
    ".agents/skills/review/notes.md",
    ".codex/config.toml",
    ".cursor/rules/style.mdc",
    "app/.claude/commands/x.md",
    ".github/copilot-instructions.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".github/pull_request_template.md",
    ".github/PULL_REQUEST_TEMPLATE/feature.md",
  ],
  packageManager: [".npmrc", "packages/a/.npmrc", ".yarnrc.yml", ".yarnrc", ".pnpmfile.cjs", "bunfig.toml", "pnpm-workspace.yaml"],
};

for (const [group, files] of Object.entries(GROUPS)) {
  test(`default list covers ${group}`, () => {
    for (const file of files) {
      assert.equal(matchSensitivePaths([file]).length, 1, `${file} should be sensitive`);
    }
  });
}

test("normal source, test and doc paths are not sensitive", () => {
  const files = [
    "src/index.js",
    "lib/review-job.js",
    "test/review.test.js",
    "README.md",
    "docs/usage.md",
    "src/components/charts/Bar.tsx",
    "package.json",
    "src/migrate.js",
    "src/sql/builder.ts",
    ".github/dependabot.yml",
    "src/claude/client.js",
  ];
  assert.deepEqual(matchSensitivePaths(files), []);
});

test("the gate records every match and names the paths in its reason", () => {
  const gate = sensitivePathGate({ ok: true, files: ["src/a.js", ".github/workflows/ci.yml", "CLAUDE.md"] });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.matched.map((m) => m.path), [".github/workflows/ci.yml", "CLAUDE.md"]);
  assert.match(gate.reason, /\.github\/workflows\/ci\.yml/);
  assert.match(gate.reason, /CLAUDE\.md/);
  assert.equal(sensitivePathGate({ ok: true, files: ["src/a.js"] }).ok, true);
});

test("an unreadable or incomplete file list fails closed", () => {
  const unreadable = sensitivePathGate({ ok: false, error: "HTTP 502" });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.reason, /could not read the PR's changed files \(HTTP 502\)/);
  assert.equal(sensitivePathGate(null).ok, false);

  const truncated = changedFilesFromEntries([{ filename: "src/a.js" }], { expectedCount: 3001 });
  assert.equal(truncated.ok, false);
  assert.match(truncated.error, /1 of the PR's 3001/);
  assert.equal(changedFilesFromEntries([{}]).ok, false);
});

test("a renamed file is checked under its old name too", () => {
  const listing = changedFilesFromEntries(
    [{ filename: "old-ci/ci.yml", previous_filename: ".github/workflows/ci.yml" }],
    { expectedCount: 1 },
  );
  assert.equal(listing.ok, true);
  assert.equal(sensitivePathGate(listing).ok, false);
});

test("owner additions apply, and the defaults cannot be removed or duplicated", () => {
  assert.deepEqual(matchSensitivePaths(["deploy/run.sh"]), []);
  assert.equal(matchSensitivePaths(["deploy/run.sh"], ["deploy/**"]).length, 1);
  assert.equal(matchSensitivePaths(["certs/server.pem"], ["*.pem"]).length, 1);
  // An empty extra list never weakens the defaults.
  assert.equal(matchSensitivePaths([".github/workflows/ci.yml"], []).length, 1);
  assert.deepEqual(
    normalizeExtraPatterns(["deploy/**", " deploy/** ", "CODEOWNERS", "", 42, "# note", "x".repeat(201)]),
    ["deploy/**"],
  );

  const settings = normalizeSettings({ sensitivePathPatterns: ["deploy/**", ".github/workflows/**"] });
  assert.deepEqual(settings.sensitivePathPatterns, ["deploy/**"]);
  const shown = publicSettings(settings).reviewRules;
  assert.deepEqual(shown.sensitivePathDefaults, [...DEFAULT_SENSITIVE_PATTERNS]);
  assert.deepEqual(normalizeSettings({}).sensitivePathPatterns, []);
});

function approvalCtx(over = {}) {
  return { autoApprove: true, matchedTests: [], ...over };
}

test("a sensitive change turns auto-approve off and is recorded on the job", async () => {
  const job = {};
  const approval = approvalCtx();
  const reason = await applySensitivePathGate(approval, {
    job,
    prUrl: "https://github.com/acme/app/pull/7",
    sha: "abc1234",
    expectedCount: 2,
    configured: true,
    log: () => {},
    listFiles: async () => ({ ok: true, files: ["src/a.js", "Dockerfile"] }),
  });
  assert.ok(reason);
  assert.equal(approval.autoApprove, false);
  assert.match(approval.withheld, /Dockerfile/);
  assert.deepEqual(approval.sensitivePaths, ["Dockerfile"]);
  assert.deepEqual(job.sensitivePathGate.matched, [{ path: "Dockerfile", pattern: "Dockerfile*" }]);
  assert.equal(job.sensitivePathGate.sha, "abc1234");
});

test("the gate adds to a CI withhold instead of hiding it, and uses settings additions", async () => {
  const job = {};
  const approval = approvalCtx({ autoApprove: false, withheld: "CI is still running on this commit: test" });
  await applySensitivePathGate(approval, {
    job,
    prUrl: "https://github.com/acme/app/pull/7",
    sha: "abc1234",
    configured: true,
    extraPatterns: ["deploy/**"],
    log: () => {},
    listFiles: async () => ({ ok: true, files: ["deploy/run.sh"] }),
  });
  assert.match(approval.withheld, /^CI is still running.*; the PR changes sensitive paths.*deploy\/run\.sh/);
  assert.equal(job.sensitivePathGate.matched.length, 1);
});

test("an unreadable list withholds approval and the job says why", async () => {
  const job = {};
  const approval = approvalCtx();
  await applySensitivePathGate(approval, {
    job,
    prUrl: "https://github.com/acme/app/pull/7",
    sha: "abc1234",
    configured: true,
    log: () => {},
    listFiles: async () => ({ ok: false, error: "gh: HTTP 502" }),
  });
  assert.equal(approval.autoApprove, false);
  assert.equal(job.sensitivePathGate.error, "gh: HTTP 502");
  assert.match(job.sensitivePathGate.reason, /could not read/);
});

test("a clean PR keeps auto-approve, and nothing is checked when auto-approve is off in config", async () => {
  const approval = approvalCtx();
  const job = {};
  const reason = await applySensitivePathGate(approval, {
    job,
    prUrl: "https://github.com/acme/app/pull/7",
    sha: "abc1234",
    configured: true,
    log: () => {},
    listFiles: async () => ({ ok: true, files: ["src/a.js"] }),
  });
  assert.equal(reason, null);
  assert.equal(approval.autoApprove, true);
  assert.deepEqual(job.sensitivePathGate.matched, []);

  let called = false;
  const off = approvalCtx({ autoApprove: false });
  await applySensitivePathGate(off, {
    job: {},
    prUrl: "x",
    configured: false,
    log: () => {},
    listFiles: async () => { called = true; return { ok: true, files: [] }; },
  });
  assert.equal(called, false);
});

test("a file list read while the PR head moved fails closed", () => {
  const moved = changedFilesFromEntries([{ filename: "src/a.js" }], {
    expectedCount: 1,
    expectedHead: "aaaaaaa1",
    headAfter: "bbbbbbb2",
  });
  assert.equal(moved.ok, false);
  assert.match(moved.error, /head moved from aaaaaaa to bbbbbbb/);
  assert.equal(sensitivePathGate(moved).ok, false);
  const same = changedFilesFromEntries([{ filename: "src/a.js" }], { expectedHead: "aaa", headAfter: "aaa" });
  assert.equal(same.ok, true);
});
