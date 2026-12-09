"use strict";

// The Claude `/model` check runs with the review's isolation flags, which still
// load project settings. It used to run from the shared temp folder, where
// another local user could plant a `.claude/settings.json` (hooks) or a
// `CLAUDE.md` for it to load. It now runs from a private, empty folder under
// PRSNOOZE_HOME, and refuses, so the model reads as unavailable, when that
// folder cannot be confirmed safe.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-probe-"));
process.env.PRSNOOZE_HOME = HOME;

const { ensurePrivateDir, claudeProbeDir } = require("../lib/private-dir");
const { getModel, resetModelCache } = require("../lib/claude-model");

const PROBE = path.join(HOME, "claude-probe");
const mode = (p) => fs.lstatSync(p).mode & 0o777;

function spyRun() {
  const calls = [];
  const run = async (_bin, _cmd, opts) => {
    calls.push({ cwd: opts.cwd, entries: fs.readdirSync(opts.cwd), mode: mode(opts.cwd) });
    return "Current model: Sonnet 5\n";
  };
  return { run, calls };
}

function reset() {
  resetModelCache();
  fs.rmSync(PROBE, { recursive: true, force: true });
}

test("the probe folder lives under PRSNOOZE_HOME, not the shared temp folder", () => {
  assert.equal(claudeProbeDir(), PROBE);
  assert.notEqual(path.dirname(claudeProbeDir()), os.tmpdir());
});

test("the model check runs from the private folder, created 0700 when missing", async () => {
  reset();
  const { run, calls } = spyRun();
  const m = await getModel({ claudeBin: "claude", run });
  assert.equal(m.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, PROBE);
  assert.notEqual(calls[0].cwd, os.tmpdir());
  assert.equal(calls[0].mode, 0o700);
  assert.deepEqual(calls[0].entries, []);
});

test("planted project files are removed before the check runs", async () => {
  reset();
  fs.mkdirSync(path.join(PROBE, ".claude"), { recursive: true, mode: 0o700 });
  fs.chmodSync(PROBE, 0o700);
  fs.writeFileSync(path.join(PROBE, ".claude", "settings.json"), '{"hooks":{}}');
  fs.writeFileSync(path.join(PROBE, "CLAUDE.md"), "planted");
  fs.writeFileSync(path.join(PROBE, "AGENTS.md"), "planted");
  const { run, calls } = spyRun();
  await getModel({ claudeBin: "claude", run, force: true });
  assert.deepEqual(calls[0].entries, []);
});

test("a planted link inside is removed without touching what it points at", () => {
  reset();
  ensurePrivateDir(PROBE);
  const outside = path.join(HOME, "outside.txt");
  fs.writeFileSync(outside, "keep me");
  fs.symlinkSync(outside, path.join(PROBE, "CLAUDE.md"));
  ensurePrivateDir(PROBE);
  assert.deepEqual(fs.readdirSync(PROBE), []);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep me");
});

test("a loose mode is set back to 0700", () => {
  reset();
  fs.mkdirSync(PROBE, { mode: 0o755 });
  fs.chmodSync(PROBE, 0o777);
  ensurePrivateDir(PROBE);
  assert.equal(mode(PROBE), 0o700);
});

test("a link in place of the folder is refused and the model reads unavailable", async () => {
  reset();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "prsnooze-elsewhere-"));
  fs.writeFileSync(path.join(elsewhere, "CLAUDE.md"), "planted");
  fs.symlinkSync(elsewhere, PROBE);
  assert.throws(() => ensurePrivateDir(PROBE), (e) => e.code === "PRIVATE_DIR_UNSAFE" && /link/.test(e.message));

  const { run, calls } = spyRun();
  const m = await getModel({ claudeBin: "claude", run, force: true });
  assert.equal(m.ok, false);
  assert.equal(m.reason, "unavailable");
  assert.equal(calls.length, 0, "the CLI never ran");
  assert.ok(fs.existsSync(path.join(elsewhere, "CLAUDE.md")), "the link's target is left alone");
  fs.unlinkSync(PROBE);
});

test("a file in place of the folder is refused", () => {
  reset();
  fs.writeFileSync(PROBE, "not a folder");
  assert.throws(() => ensurePrivateDir(PROBE), (e) => e.code === "PRIVATE_DIR_UNSAFE" && /not a folder/.test(e.message));
  fs.unlinkSync(PROBE);
});

test("a folder owned by another user is refused", { skip: typeof process.getuid !== "function" }, () => {
  reset();
  fs.mkdirSync(PROBE, { mode: 0o700 });
  const realGetuid = process.getuid;
  // Chowning needs root, so pretend to be someone else instead.
  process.getuid = () => realGetuid() + 1;
  try {
    assert.throws(() => ensurePrivateDir(PROBE), (e) => e.code === "PRIVATE_DIR_UNSAFE" && /another user/.test(e.message));
  } finally {
    process.getuid = realGetuid;
  }
});
