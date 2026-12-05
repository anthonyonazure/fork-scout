// Remembered answers, exports, saved scans and release alerts.
const test = require("node:test");
const assert = require("node:assert");
const Cache = require("../cache.js");
const Exp = require("../export.js");
const W = require("../watch.js");

// ---- cache
test("cache: fresh answers are reused, stale ones are re-asked with the ETag", () => {
  const now = 1e9;
  assert.strictEqual(Cache.decide(null, now), "miss");
  assert.strictEqual(Cache.decide({ t: now - 1000, etag: "x" }, now), "fresh");
  assert.strictEqual(Cache.decide({ t: now - Cache.FRESH_MS - 1, etag: "x" }, now), "revalidate");
  assert.strictEqual(Cache.decide({ t: now - Cache.FRESH_MS - 1 }, now), "miss");
  assert.strictEqual(Cache.decide({ t: now - 1000, etag: "x" }, now, { refresh: true }), "revalidate", "Refresh skips the fresh window but still saves the request when unchanged");
});
test("cache: evicts the oldest entries until everything fits", () => {
  const idx = { a: { t: 1, n: 40 }, b: { t: 3, n: 40 }, c: { t: 2, n: 40 } };
  assert.deepStrictEqual(Cache.evict(idx, 50), ["a", "c"]);
  assert.deepStrictEqual(Cache.evict(idx, 1000), []);
  assert.ok(Cache.storable(1000) && !Cache.storable(Cache.MAX_ENTRY + 1));
});

test("cache: big comparison answers are trimmed to what fork-scout reads, with the same scan fingerprint", () => {
  const Scan = require("../scanlib.js");
  const commit = (sha, msg, date) => ({ sha, url: "https://api.github.com/x".repeat(20), html_url: "h", author: { login: "a", avatar_url: "u".repeat(80) },
    parents: [{ sha: "p", url: "u" }], commit: { message: msg, author: { name: "A", email: "a@x", date }, committer: { name: "C", email: "c@x", date }, tree: { sha: "t" } } });
  const full = { ahead_by: 2, behind_by: 5, status: "diverged", total_commits: 2, url: "u", html_url: "h", permalink_url: "p",
    base_commit: commit("b", "base", "2026-01-01T00:00:00Z"), merge_base_commit: commit("m", "base", "2026-01-02T00:00:00Z"),
    commits: [commit("c1", "Add x", "2026-02-01T00:00:00Z"), commit("c2", "Fix y\n\nbody", "2026-02-02T00:00:00Z")],
    files: [{ filename: "a.py", status: "modified", changes: 3, additions: 2, deletions: 1, sha: "f1", patch: "@@\n+x", blob_url: "b", raw_url: "r", contents_url: "c" }] };
  const slim = Cache.slimCompare(full);
  assert.strictEqual(Scan.fingerprint(slim), Scan.fingerprint(full));
  assert.ok(JSON.stringify(slim).length < JSON.stringify(full).length / 2);
  assert.deepStrictEqual(slim.files[0], { filename: "a.py", status: "modified", changes: 3, additions: 2, deletions: 1, sha: "f1", patch: "@@\n+x" });
  assert.strictEqual(slim.commits[1].commit.message, "Fix y\n\nbody");
  assert.strictEqual(slim.commits[1].commit.committer.date, "2026-02-02T00:00:00Z");
  assert.strictEqual(slim.merge_base_commit.commit.committer.date, "2026-01-02T00:00:00Z");
  assert.ok(Cache.isComparePath("/repos/o/r/compare/main...u:main") && !Cache.isComparePath("/repos/o/r/forks"));
});

// ---- export
const row = (over = {}) => ({
  fork: { full_name: "alice/tool", stargazers_count: 2, licence: "MIT" }, unique: true, ahead: 3, behind: 1, lastCommit: "2026-12-01T00:00:00Z",
  scan: { verdict: "REVIEW BEFORE FORKING", counts: { HIGH: 0, MEDIUM: 1, LOW: 0 }, findings: [["MEDIUM", "sends data out", "a.py", 3, "posts to a server"]] },
  cmp: { titles: ["Add proxy", "Fix"] }, ...over });
const meta = { site: "github.com", repo: "octo/tool", web: "https://github.com", upstreamLicence: "MIT", summary: "Checked 1.", at: Date.parse("2026-12-05T12:00:00Z") };

test("CSV: a stranger's text cannot become a spreadsheet formula", () => {
  assert.strictEqual(Exp.csvCell("=HYPERLINK(\"http://evil\")"), "\"'=HYPERLINK(\"\"http://evil\"\")\"");
  assert.strictEqual(Exp.csvCell("+1"), "'+1");
  assert.strictEqual(Exp.csvCell("-cmd"), "'-cmd");
  assert.strictEqual(Exp.csvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.strictEqual(Exp.csvCell("plain"), "plain");
  assert.strictEqual(Exp.csvCell("a,b"), "\"a,b\"");
  assert.strictEqual(Exp.csvCell(null), "");
});
test("CSV: one line per fork, with the new columns", () => {
  const csv = Exp.toCsv(Exp.forkTable([row(), row({ fork: { full_name: "bob/tool", stargazers_count: 0, licence: "GPL-3.0" }, unique: false, ahead: 0, scan: null, cmp: null })], meta));
  const lines = csv.trim().split("\r\n");
  assert.strictEqual(lines.length, 3);
  assert.match(lines[0], /^Fork,Address,Commits of its own,Ahead,Behind,Last commit,Stars,Licence,Licence differs from original/);
  assert.match(lines[1], /^alice\/tool,https:\/\/github.com\/alice\/tool,yes,3,1,2026-12-01,2,MIT,no,check before copying,0,1,0,,Add proxy \/ Fix$/);
  assert.match(lines[2], /bob\/tool,.*,no,0,1,.*GPL-3.0,yes,not scanned/);
});
test("Markdown: cells are escaped so a fork cannot add links, images or markup", () => {
  const evil = row({ fork: { full_name: "x/y", stargazers_count: 0, licence: "MIT" }, cmp: { titles: ["a | b <img src=x onerror=1> [link](http://e) ![i](http://e)"] } });
  const md = Exp.forkMarkdown([evil], meta);
  assert.ok(!md.includes("<img"));
  assert.ok(md.includes("a \\| b &lt;img"));
  assert.ok(md.includes("\\[link\\](http://e)"));
  assert.ok(md.includes("\\!\\[i\\]"));
  assert.match(md, /^# Forks of octo\/tool on github\.com/);
  assert.match(md, /## Flagged items/);
});
test("search results export", () => {
  const t = Exp.searchTable([{ full_name: "a/b", fork: true, stargazers_count: 4, language: "Go", license: { spdx_id: "MIT" }, pushed_at: "2026-11-01T00:00:00Z", topics: ["x", "y"], description: "=bad" }], "https://github.com");
  assert.match(Exp.toCsv(t), /a\/b,https:\/\/github.com\/a\/b,yes,4,Go,MIT,2026-11-01,x y,'=bad/);
});
test("file names are safe", () => {
  assert.strictEqual(Exp.fileName(["", "octo", "my tool/../x"], "csv", Date.parse("2026-12-05T00:00:00Z")), "fork-scout-octo-my-tool-..-x-2026-12-05.csv");
});
test("saved scans: named, rerun updates the last run", () => {
  let r = Exp.saveScan([], { name: "Tool forks", site: "github.com", repo: "octo/tool", showUntouched: true }, 1);
  assert.ok(r.ok);
  assert.strictEqual(Exp.saveScan([], { name: "", site: "github.com", repo: "octo/tool" }).ok, false);
  assert.strictEqual(Exp.saveScan([], { name: "x", site: "github.com", repo: "bad repo" }).ok, false);
  const after = Exp.noteRun(r.list, "github.com", "octo/tool", { unique: 2, checked: 9, untouched: 3, neverPushed: 4 }, 5);
  assert.deepStrictEqual(after[0].lastRun, { at: 5, unique: 2, checked: 9, untouched: 7 });
});

// ---- release alerts
test("watching: a fork watches its original; the first release sets a baseline without an alert", () => {
  let r = W.addWatch([], { site: "github.com", repo: "me/macArmyKnife", upstream: "orig/Vorssaint" }, 1);
  assert.ok(r.ok);
  let w = r.list[0];
  let out = W.applyCheck(w, { kind: "release", tag: "v1.0", name: "1.0", url: "https://github.com/orig/Vorssaint/releases/tag/v1.0", etag: "e1" }, 2);
  assert.strictEqual(out.isNew, false);
  assert.strictEqual(out.watch.unseen, false);
  out = W.applyCheck(out.watch, { kind: "unchanged" }, 3);
  assert.strictEqual(out.isNew, false);
  assert.strictEqual(out.watch.etag, "e1");
  out = W.applyCheck(out.watch, { kind: "release", tag: "v1.1", name: "1.1", etag: "e2" }, 4);
  assert.strictEqual(out.isNew, true);
  assert.strictEqual(out.watch.unseen, true);
  assert.strictEqual(W.unseenCount([out.watch]), 1);
  assert.strictEqual(W.unseenCount(W.markSeen([out.watch], "github.com", "me/macArmyKnife")), 0);
  assert.strictEqual(W.unseenCount(W.markSeen([out.watch], null)), 0);
});
test("watching: errors and missing releases are recorded, not alerted", () => {
  const w = W.addWatch([], { site: "github.com", repo: "a/b", upstream: "a/b" }).list[0];
  assert.strictEqual(W.applyCheck(w, { kind: "none" }).isNew, false);
  const e = W.applyCheck(w, { kind: "error", error: "limit used up" });
  assert.strictEqual(e.watch.lastError, "limit used up");
});
test("watching: duplicates replaced, names checked, list capped", () => {
  let list = W.addWatch([], { site: "github.com", repo: "a/b", upstream: "a/b" }).list;
  list = W.addWatch(list, { site: "github.com", repo: "a/b", upstream: "a/b" }).list;
  assert.strictEqual(list.length, 1);
  assert.strictEqual(W.addWatch([], { site: "github.com", repo: "../x", upstream: "a/b" }).ok, false);
  const full = Array.from({ length: W.MAX_WATCHES }, (_, i) => ({ site: "github.com", repo: `u/r${i}` }));
  assert.strictEqual(W.addWatch(full, { site: "github.com", repo: "u/new", upstream: "u/new" }).ok, false);
  assert.strictEqual(W.removeWatch(list, "github.com", "a/b").length, 0);
});
test("watching: release links are kept only when they point at the site", () => {
  assert.strictEqual(W.readRelease({ tag_name: "v1", html_url: "https://github.com/a/b/releases/v1" }, "https://github.com").url, "https://github.com/a/b/releases/v1");
  assert.strictEqual(W.readRelease({ tag_name: "v1", html_url: "javascript:alert(1)" }, "https://github.com").url, "");
  assert.strictEqual(W.readRelease({ tag_name: "v1", html_url: "https://github.com.evil.example/x" }, "https://github.com").url, "");
  assert.strictEqual(W.readRelease({}, "https://github.com").kind, "error");
});
