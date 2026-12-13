"use strict";

// Sensitive paths: files where a change can alter how code is built, deployed,
// reviewed or installed. If a PR touches any of them, the run may still review
// and comment, but it cannot approve automatically. A person can still approve
// through the forced-approval route, which has its own gate.
//
// Pattern rules (case is ignored, so a doubtful match turns approval off):
//   - no "/" in the pattern: matches a file name at any depth ("*.sql")
//   - a "/" in the pattern: matched against the whole path from the repo root
//   - "**" matches any number of folders, "*" anything except "/", "?" one char
//
// The owner can add patterns in instance settings. The defaults below always
// apply and cannot be removed there.

const DEFAULT_SENSITIVE_PATTERNS = Object.freeze([
  // CI configuration
  ".github/workflows/**",
  ".github/actions/**",
  ".gitlab-ci.yml",
  "Jenkinsfile*",
  ".circleci/**",
  ".buildkite/**",
  "azure-pipelines.yml",
  "bitbucket-pipelines.yml",
  ".travis.yml",
  // Code ownership
  "CODEOWNERS",
  // Database migrations
  "**/migrations/**",
  "*.sql",
  // Container images
  "Dockerfile*",
  // Infrastructure
  "*.tf",
  "*.tfvars",
  "Chart.yaml",
  "kustomization.yaml",
  "kustomization.yml",
  "**/helm/**",
  "**/k8s/**",
  "**/kubernetes/**",
  // Agent instructions and review rules
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  ".mcp.json",
  "GEMINI.md",
  "CONTRIBUTING.md",
  "SKILL.md",
  "**/.claude/**",
  "**/.agents/**",
  "**/.codex/**",
  "**/.cursor/**",
  ".cursorrules",
  ".github/copilot-instructions.md",
  ".github/instructions/**",
  "PULL_REQUEST_TEMPLATE*",
  "**/PULL_REQUEST_TEMPLATE/**",
  // Package-manager configuration
  ".npmrc",
  ".yarnrc*",
  ".pnpmfile.cjs",
  "bunfig.toml",
  "pnpm-workspace.yaml",
]);

const MAX_EXTRA_PATTERNS = 100;
const MAX_PATTERN_LENGTH = 200;

function escapeRegex(ch) {
  return /[\\^$.+()|{}[\]]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegex(pattern) {
  let p = String(pattern).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  // A trailing "/" means "this folder and everything in it".
  if (p.endsWith("/")) p += "**";
  let re = "";
  for (let i = 0; i < p.length; i += 1) {
    const ch = p[i];
    if (ch === "*") {
      if (p[i + 1] === "*") {
        i += 1;
        if (p[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += escapeRegex(ch);
    }
  }
  return new RegExp(`^${re}$`, "i");
}

function compile(pattern) {
  const anchored = String(pattern).replace(/\/+$/, "").includes("/");
  return { pattern, anchored, re: globToRegex(pattern) };
}

function matchesCompiled(file, compiled) {
  const normalized = String(file || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!normalized) return false;
  if (compiled.anchored) return compiled.re.test(normalized);
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return compiled.re.test(base);
}

/**
 * Clean the owner's extra patterns from settings: strings only, trimmed,
 * deduplicated, bounded. Defaults are never stored, so they cannot be removed.
 */
function normalizeExtraPatterns(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/\r?\n/)
      : [];
  const defaults = new Set(DEFAULT_SENSITIVE_PATTERNS.map((p) => p.toLowerCase()));
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const pattern = raw.trim();
    if (!pattern || pattern.startsWith("#") || pattern.length > MAX_PATTERN_LENGTH) continue;
    const key = pattern.toLowerCase();
    if (defaults.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(pattern);
    if (out.length >= MAX_EXTRA_PATTERNS) break;
  }
  return out;
}

function sensitivePatterns(extra = []) {
  return [...DEFAULT_SENSITIVE_PATTERNS, ...normalizeExtraPatterns(extra)];
}

/** Which of `files` match any sensitive pattern. Pure. */
function matchSensitivePaths(files, extra = []) {
  const compiled = sensitivePatterns(extra).map(compile);
  const matched = [];
  for (const file of files || []) {
    const hit = compiled.find((c) => matchesCompiled(file, c));
    if (hit) matched.push({ path: String(file), pattern: hit.pattern });
  }
  return matched;
}

/**
 * Decide whether the changed files let an automatic approval through.
 * `listing` is { ok, files, error } from fetchChangedFiles. Fails closed: an
 * unreadable or incomplete list holds the approval just like a match does.
 */
function sensitivePathGate(listing, extra = []) {
  if (!listing?.ok) {
    return {
      ok: false,
      matched: [],
      error: listing?.error || "lookup failed",
      reason: `could not read the PR's changed files (${listing?.error || "lookup failed"}), so sensitive paths could not be ruled out`,
    };
  }
  const matched = matchSensitivePaths(listing.files, extra);
  if (!matched.length) return { ok: true, matched: [], error: null, reason: null };
  const shown = matched.slice(0, 10).map((m) => m.path).join(", ");
  const more = matched.length > 10 ? `, +${matched.length - 10} more` : "";
  return {
    ok: false,
    matched,
    error: null,
    reason:
      `the PR changes sensitive paths (CI, ownership, migrations, containers, infrastructure, ` +
      `agent instructions or package-manager config), which need a person's approval: ${shown}${more}`,
  };
}

module.exports = {
  DEFAULT_SENSITIVE_PATTERNS,
  MAX_EXTRA_PATTERNS,
  MAX_PATTERN_LENGTH,
  globToRegex,
  matchSensitivePaths,
  normalizeExtraPatterns,
  sensitivePathGate,
  sensitivePatterns,
};
