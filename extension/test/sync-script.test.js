// Runs workflows/sync.sh against real local git repositories: an "original" with releases, a "fork" with its own
// change, and a checkout of the fork like the one GitHub Actions makes. Needs git, bash and python3 (CI has all three).
// Each case runs with every bash found (macOS ships bash 3.2; CI has bash 5).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const SCRIPT = path.join(__dirname, "..", "workflows", "sync.sh");
const GIT_ENV = { GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();
const shells = [...new Set(["bash", "/bin/bash"].filter((b) => spawnSync(b, ["-c", "true"]).status === 0))];

function write(dir, file, text) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

/** Builds the three repositories. The original has releases v1 and v2 (and v3, which clashes with the fork). */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-sync-"));
  const up = path.join(root, "upstream");
  git(root, "init", "-q", "-b", "main", up);
  write(up, "app.txt", "line one\nline two\nline three\n");
  git(up, "add", "-A"); git(up, "commit", "-q", "-m", "first"); git(up, "tag", "v1");
  write(up, "feature.txt", "upstream feature\n");
  git(up, "add", "-A"); git(up, "commit", "-q", "-m", "upstream adds a feature"); git(up, "tag", "v2");
  write(up, "app.txt", "line one\nline TWO from upstream\nline three\n");
  git(up, "add", "-A"); git(up, "commit", "-q", "-m", "upstream rewrites line two"); git(up, "tag", "v3");

  const origin = path.join(root, "fork.git"); // the fork on "GitHub"
  const seed = path.join(root, "seed");
  git(root, "clone", "-q", up, seed);
  git(seed, "checkout", "-q", "-B", "main", "v1");
  write(seed, "app.txt", "line one\nline two changed by the fork\nline three\n");
  write(seed, "mine.txt", "the fork's own file\n");
  git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "the fork's own change");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(seed, "push", "-q", origin, "main:main");

  const work = path.join(root, "work"); // what actions/checkout makes
  git(root, "clone", "-q", origin, work);
  return { root, up, origin, work, forkHead: git(origin, "rev-parse", "main") };
}

function run(fx, shell, env) {
  const result = path.join(fx.root, "result.json");
  // Started exactly the way GitHub Actions starts a bash step: no profile, stop at the first error, fail a pipeline on any part.
  const r = spawnSync(shell, ["--noprofile", "--norc", "-e", "-o", "pipefail", SCRIPT], {
    cwd: fx.work, encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, UPSTREAM: "octo/original", UPSTREAM_URL: fx.up, BRANCH: "main", NO_PR: "1", RESULT_FILE: result,
      GITHUB_REPOSITORY: "me/fork", GITHUB_STEP_SUMMARY: path.join(fx.root, "summary.md"), ...env },
  });
  const json = fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, "utf8")) : null;
  return { code: r.status, out: r.stdout, json, summary: fs.existsSync(path.join(fx.root, "summary.md")) ? fs.readFileSync(path.join(fx.root, "summary.md"), "utf8") : "" };
}

const remoteBranches = (fx) => git(fx.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();

for (const shell of shells) {
  const label = `(${shell})`;

  test(`a check finds no clashes and changes nothing ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, { TARGET_TAG: "v2", DRY_RUN: "true" });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.json.status, "clean");
    assert.strictEqual(r.json.dry_run, true);
    assert.deepStrictEqual([r.json.ahead, r.json.behind], [1, 1]);
    assert.deepStrictEqual(remoteBranches(fx), ["main"], "nothing pushed");
    assert.strictEqual(git(fx.origin, "rev-parse", "main"), fx.forkHead);
    assert.match(r.out, /^::notice title=fork-scout-result::\{.*"status":"clean"/m);
    assert.match(r.out, /^::stop-commands::fs[0-9a-f]{16}$/m, "workflow commands are switched off while git runs");
    assert.match(r.summary, /## fork-scout sync/);
  });

  test(`an update pushes a new branch with the release and the fork's change, and leaves the fork's branch alone ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, { TARGET_TAG: "v2", DRY_RUN: "false" });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.json.status, "clean");
    assert.strictEqual(r.json.sync_branch, "fork-scout/sync-v2");
    assert.deepStrictEqual(remoteBranches(fx), ["fork-scout/sync-v2", "main"]);
    assert.strictEqual(git(fx.origin, "rev-parse", "main"), fx.forkHead, "the fork's branch did not move");
    const files = git(fx.origin, "ls-tree", "--name-only", "fork-scout/sync-v2").split("\n");
    assert.ok(files.includes("feature.txt") && files.includes("mine.txt"), files.join(","));
    assert.strictEqual(git(fx.origin, "rev-list", "--count", "--merges", "main..fork-scout/sync-v2"), "1", "merge mode adds one merge commit");
  });

  test(`replay mode puts the fork's own commits on top of the release ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, { TARGET_TAG: "v2", DRY_RUN: "false", MODE: "replay" });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.json.mode, "replay");
    assert.strictEqual(git(fx.work, "rev-list", "--count", "--merges", "v2..origin/fork-scout/sync-v2"), "0");
    assert.strictEqual(git(fx.work, "rev-list", "--count", "v2..origin/fork-scout/sync-v2"), "1");
    assert.strictEqual(git(fx.origin, "rev-parse", "main"), fx.forkHead);
  });

  test(`a clash changes nothing, lists the file, and fails the run so it is noticed ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, { TARGET_TAG: "v3", DRY_RUN: "false" });
    assert.strictEqual(r.code, 2, r.out);
    assert.strictEqual(r.json.status, "conflicts");
    assert.deepStrictEqual(r.json.conflicts, ["app.txt"]);
    assert.deepStrictEqual(remoteBranches(fx), ["main"]);
    assert.strictEqual(git(fx.work, "status", "--porcelain"), "", "the checkout is left clean");
    assert.match(r.summary, /`app\.txt`/);
  });

  test(`a branch that already has the release is reported as up to date ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, { TARGET_TAG: "v1", DRY_RUN: "false" });
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.json.status, "up-to-date");
    assert.deepStrictEqual(remoteBranches(fx), ["main"]);
  });

  test(`unsafe or missing inputs are refused before anything happens ${label}`, () => {
    for (const [env, status] of [
      [{ TARGET_TAG: "--upload-pack=evil" }, "error"], [{ TARGET_TAG: "v1..v2" }, "error"], [{ TARGET_TAG: "v9" }, "error"],
      [{ TARGET_TAG: "v2", MODE: "squash" }, "error"], [{ TARGET_TAG: "v2", DRY_RUN: "maybe" }, "error"],
      [{ TARGET_TAG: "v2", UPSTREAM: "not a name" }, "error"], [{ TARGET_TAG: "v2", BRANCH: "bad..branch" }, "error"],
    ]) {
      const fx = fixture();
      const r = run(fx, shell, env);
      assert.strictEqual(r.json && r.json.status, status, JSON.stringify(env) + r.out);
      assert.notStrictEqual(r.code, 0);
      assert.deepStrictEqual(remoteBranches(fx), ["main"]);
    }
  });
}

for (const shell of shells) {
  test(`with no branch given it finds the default branch, even started with -e as GitHub does (${shell})`, () => {
    const fx = fixture();
    git(fx.work, "remote", "set-head", "origin", "-d"); // actions/checkout leaves no origin/HEAD
    const r = run(fx, shell, { TARGET_TAG: "v2", DRY_RUN: "true", BRANCH: "", GITHUB_REPOSITORY: "" });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.json.branch, "main");
    assert.strictEqual(r.json.status, "clean");
  });
}
