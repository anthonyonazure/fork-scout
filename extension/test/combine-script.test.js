// Runs workflows/combine.sh against real local git repositories: an "original", several forks of it, and a checkout
// of the user's own fork like the one GitHub Actions makes. Needs git, bash and python3. Each case runs with every bash
// found, started the way GitHub Actions starts a step.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const SCRIPT = path.join(__dirname, "..", "workflows", "combine.sh");
const GIT_ENV = { GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();
const shells = [...new Set(["bash", "/bin/bash"].filter((b) => spawnSync(b, ["-c", "true"]).status === 0))];
const TARGET = "fork-scout/combine-test1234";

function write(dir, file, text) { fs.writeFileSync(path.join(dir, file), text); }
function commit(dir, msg, author = "Test") {
  git(dir, "add", "-A");
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir, env: { ...process.env, ...GIT_ENV, GIT_AUTHOR_NAME: author } });
  return git(dir, "rev-parse", "HEAD");
}

/** The original, its forks (as bare repositories that allow fetching any commit by id), and the user's fork. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fs-combine-"));
  const up = path.join(root, "upstream");
  git(root, "init", "-q", "-b", "main", up);
  write(up, "app.txt", "one\ntwo\nthree\n");
  const v0 = commit(up, "first");
  // fork F starts here and edits line two; the original later changes line two too, so F clashes with the original.
  const work = (name, from) => { const d = path.join(root, `w-${name}`); git(root, "clone", "-q", up, d); git(d, "checkout", "-q", "-B", "main", from); return d; };
  const f = work("f", v0);
  write(f, "app.txt", "one\ntwo from F\nthree\n");
  const F1 = commit(f, "F edits line two", "Frank");
  write(up, "app.txt", "one\nTWO\nthree\n");
  commit(up, "original rewrites line two");
  const base = git(up, "rev-parse", "HEAD");

  const a = work("a", base);
  write(a, "a.txt", "a1\n"); const A1 = commit(a, "A adds a.txt", "Alice");
  write(a, "a.txt", "a1\na2\n"); const A2 = commit(a, "A extends a.txt", "Alice");
  const b = work("b", base);
  write(b, "app.txt", "one\nTWO by B\nthree\n"); const B1 = commit(b, "B edits line two", "Bob");
  const c = work("c", base);
  write(c, "app.txt", "one\nTWO by C\nthree\n"); const C1 = commit(c, "C edits line two", "Carol");
  const d = work("d", base);
  write(d, "d1.txt", "d1\n"); const D1 = commit(d, "D adds d1", "Dana");
  write(d, "app.txt", "one\nTWO by D\nthree\n"); const D2 = commit(d, "D edits line two", "Dana");
  write(d, "d3.txt", "d3\n"); const D3 = commit(d, "D adds d3", "Dana");
  const e = work("e", v0);
  write(e, "e.txt", "e\n"); const E1 = commit(e, "E adds e.txt", "Eve");
  git(e, "pull", "-q", "--no-rebase", "--no-edit", up, "main");
  const E2 = git(e, "rev-parse", "HEAD");

  const forks = {};
  for (const [owner, dir] of [["alice", a], ["bob", b], ["carol", c], ["dana", d], ["eve", e], ["frank", f]]) {
    const bare = path.join(root, owner, "proj.git");
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(dir, "push", "-q", bare, "main:main");
    forks[owner] = { bare, dir };
  }
  const dest = path.join(root, "me", "proj.git"); // the user's own fork
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", dest);
  git(up, "push", "-q", dest, "main:main");
  const checkout = path.join(root, "checkout");
  git(root, "clone", "-q", dest, checkout);
  return { root, up, dest, checkout, forks, sha: { v0, base, A1, A2, B1, C1, D1, D2, D3, E1, E2, F1 }, destMain: git(dest, "rev-parse", "main") };
}

function run(fx, shell, picks, env = {}) {
  const result = path.join(fx.root, `result-${Math.random().toString(36).slice(2)}.json`);
  const r = spawnSync(shell, ["--noprofile", "--norc", "-e", "-o", "pipefail", SCRIPT], {
    cwd: fx.checkout, encoding: "utf8",
    env: { ...process.env, ...GIT_ENV, UPSTREAM: "octo/proj", UPSTREAM_URL: fx.up, BASE: "main", FORK_URL_PREFIX: `${fx.root}/`, NO_PR: "1",
      RESULT_FILE: result, GITHUB_REPOSITORY: "me/proj", TARGET, DRY_RUN: "true", PICKS: JSON.stringify(picks), ...env },
  });
  return { code: r.status, out: r.stdout + r.stderr, json: fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, "utf8")) : null };
}
const pick = (fork, head, commits = "all") => ({ fork: `${fork}/proj`, head, commits, licence: "MIT", scan: "no red flags" });
const destBranches = (fx) => git(fx.dest, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();

for (const shell of shells) {
  const label = `(${shell})`;

  test(`whole forks: a clashing fork is left out entirely, the rest are copied, nothing pushed on a check ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, [pick("alice", fx.sha.A2), pick("bob", fx.sha.B1), pick("carol", fx.sha.C1)]);
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.json.status, "partial");
    assert.deepStrictEqual(r.json.picks.map((p) => [p.fork, p.status, p.applied, p.total]), [["alice/proj", "applied", 2, 2], ["bob/proj", "applied", 1, 1], ["carol/proj", "clash", 0, 1]]);
    assert.deepStrictEqual(r.json.picks[2].clash_files, ["app.txt"]);
    assert.deepStrictEqual(destBranches(fx), ["main"], "a check pushes nothing");
    assert.match(r.out, /::notice title=fork-scout-result::\{.*"kind":"combine"/);
  });

  test(`a real run pushes one new branch with the copies and a provenance file, and leaves main alone ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, [pick("alice", fx.sha.A2), pick("bob", fx.sha.B1)], { DRY_RUN: "false" });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.json.status, "clean");
    assert.deepStrictEqual(destBranches(fx), [TARGET, "main"]);
    assert.strictEqual(git(fx.dest, "rev-parse", "main"), fx.destMain);
    const files = git(fx.dest, "ls-tree", "--name-only", TARGET).split("\n");
    assert.ok(files.includes("a.txt") && files.includes("FORK-SCOUT-PROVENANCE.md"), files.join(","));
    assert.strictEqual(git(fx.dest, "show", `${TARGET}:app.txt`), "one\nTWO by B\nthree");
    const prov = git(fx.dest, "show", `${TARGET}:FORK-SCOUT-PROVENANCE.md`);
    assert.match(prov, /## `alice\/proj`/);
    assert.match(prov, new RegExp("`" + fx.sha.A1.slice(0, 12) + "` `A adds a.txt` by `Alice`"));
    assert.match(prov, /- Licence: `MIT`/);
    const authors = git(fx.dest, "log", "--format=%an", `main..${TARGET}`).split("\n");
    assert.ok(authors.includes("Alice") && authors.includes("Bob"), "authors are kept");
    assert.match(git(fx.dest, "log", "-1", "--format=%B", `${TARGET}~1`), /cherry picked from commit/);
  });

  test(`chosen commits: only the clashing commit is left out ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, [pick("bob", fx.sha.B1), pick("dana", fx.sha.D3, [fx.sha.D1, fx.sha.D2, fx.sha.D3])]);
    assert.strictEqual(r.code, 0, r.out);
    const dana = r.json.picks[1];
    assert.deepStrictEqual([dana.mode, dana.status, dana.applied, dana.total], ["chosen", "partial", 2, 3]);
    assert.deepStrictEqual(dana.skipped, [{ sha: fx.sha.D2, files: ["app.txt"] }]);
  });

  test(`a fork that clashes with the original itself: nothing copied, run marked failed ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, [pick("frank", fx.sha.F1)], { DRY_RUN: "false" });
    assert.strictEqual(r.code, 2, r.out);
    assert.strictEqual(r.json.status, "conflicts");
    assert.deepStrictEqual(destBranches(fx), ["main"]);
  });

  test(`merge commits are not copied, and only the fork's own commits count ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, [pick("eve", fx.sha.E2)]);
    assert.strictEqual(r.code, 0, r.out);
    assert.deepStrictEqual([r.json.picks[0].applied, r.json.picks[0].total], [1, 1]);
  });

  test(`each fork is copied as it was when scanned, even if it has moved on since ${label}`, () => {
    const fx = fixture();
    write(fx.forks.alice.dir, "a3.txt", "added after the scan\n");
    commit(fx.forks.alice.dir, "A adds something after the scan", "Alice");
    git(fx.forks.alice.dir, "push", "-q", fx.forks.alice.bare, "main:main");
    const r = run(fx, shell, [pick("alice", fx.sha.A2)], { DRY_RUN: "false" });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.json.picks[0].applied, 2);
    assert.ok(!git(fx.dest, "ls-tree", "--name-only", TARGET).split("\n").includes("a3.txt"), "nothing after the scanned commit");
  });

  test(`a chosen commit that is not the fork's own is ignored and said so ${label}`, () => {
    const fx = fixture();
    const r = run(fx, shell, [pick("dana", fx.sha.D3, [fx.sha.D1, fx.sha.v0])]);
    assert.strictEqual(r.json.picks[0].applied, 1);
    assert.match(r.json.picks[0].note, /1 chosen commit\(s\) are not among the fork's own commits/);
  });

  test(`unsafe or broken inputs are refused before anything happens ${label}`, () => {
    for (const [picks, env] of [
      ["not json", {}], [[], {}], [[{ fork: "a/b", head: "short", commits: "all" }], {}], [[{ fork: "../x", head: "a".repeat(40), commits: "all" }], {}],
      [Array.from({ length: 21 }, () => ({ fork: "a/b", head: "a".repeat(40), commits: "all" })), {}],
      [[{ fork: "a/b", head: "a".repeat(40), commits: "all", licence: "MIT; rm -rf /" }], {}],
      [[{ fork: "a/b", head: "a".repeat(40), commits: "all" }], { TARGET: "main" }], [[{ fork: "a/b", head: "a".repeat(40), commits: "all" }], { DRY_RUN: "maybe" }],
    ]) {
      const fx = fixture();
      const r = run(fx, shell, [], { PICKS: typeof picks === "string" ? picks : JSON.stringify(picks), ...env });
      assert.strictEqual(r.json && r.json.status, "error", JSON.stringify(picks).slice(0, 80) + r.out);
      assert.strictEqual(r.code, 1);
      assert.deepStrictEqual(destBranches(fx), ["main"]);
    }
  });
}
