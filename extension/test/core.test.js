// The fork list engine: keeps untouched copies (hidden by default), dates, licences, and the panel's scan rules.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

globalThis.self = globalThis;
self.ForkScoutScan = require("../scanlib.js");
const Core = require("../core.js");
const R = self.ForkScoutScan.prepare(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "rules.json"), "utf8")));
const NOW = Date.parse("2026-12-05T12:00:00Z");
const iso = (daysAgo) => new Date(NOW - daysAgo * 86400000).toISOString();

const fork = (login, over = {}) => ({ full_name: `${login}/tool`, name: "tool", owner: { login }, default_branch: "main", stargazers_count: 1,
  created_at: iso(100), pushed_at: iso(5), license: { spdx_id: "MIT" }, ...over });
const commit = (msg, daysAgo) => ({ commit: { message: msg, committer: { date: iso(daysAgo) } } });

/** A fake background worker answering the requests loadForks makes. */
function fakeGithub(answers) {
  const asked = [];
  globalThis.chrome = { runtime: { sendMessage: async (msg) => { asked.push(msg); const a = answers(msg.path); return a ? { ok: true, data: a } : { ok: false, error: "nope" }; } } };
  return asked;
}

test("lastCommitDate: the fork's own newest commit, or where it stopped", () => {
  assert.strictEqual(Core.lastCommitDate({ ahead_by: 2, commits: [commit("a", 9), commit("b", 3)] }), iso(3));
  assert.strictEqual(Core.lastCommitDate({ ahead_by: 0, commits: [], merge_base_commit: commit("base", 40) }), iso(40));
  assert.strictEqual(Core.lastCommitDate({ ahead_by: 0 }), null);
});

test("loadForks keeps untouched copies, marks unique commits, and records the original's licence", async () => {
  const forks = [
    fork("alice", { pushed_at: iso(3) }), // has its own commits, pushed most recently
    fork("bob"), // pushed, but only synced: nothing of its own
    fork("carol", { pushed_at: iso(100), created_at: iso(50), license: null }), // never pushed after copying
    fork("dave", { license: { spdx_id: "GPL-3.0" } }),
  ];
  const asked = fakeGithub((p) => {
    if (p === "/repos/octo/tool") return { default_branch: "main", license: { spdx_id: "MIT" } };
    if (p.startsWith("/repos/octo/tool/forks")) return forks;
    if (p.includes("...alice:")) return { ahead_by: 2, behind_by: 3, commits: [commit("Add proxy", 4), commit("Fix", 2)], files: [{ filename: "a.py", status: "modified", changes: 2, sha: "1", patch: "@@\n+x = 1" }] };
    if (p.includes("...bob:")) return { ahead_by: 0, behind_by: 7, commits: [], merge_base_commit: commit("base", 30), files: [] };
    if (p.includes("...dave:")) return { ahead_by: 1, behind_by: 0, commits: [commit("Relicense", 1)], files: [{ filename: "LICENSE", status: "modified", changes: 600, sha: "2", patch: "@@\n+GPL" }] };
    return null;
  });
  let last;
  const counts = await Core.loadForks({ site: "github.com", owner: "octo", repo: "tool", R, onRows: (rows) => (last = rows), onStatus: () => {}, now: NOW });
  assert.strictEqual(asked.filter((m) => m.path.includes("/compare/")).length, 3, "the never-pushed fork costs no request");
  assert.deepStrictEqual({ unique: counts.unique, untouched: counts.untouched, neverPushed: counts.neverPushed, upstream: counts.upstreamLicence },
    { unique: 2, untouched: 1, neverPushed: 1, upstream: "MIT" });
  assert.deepStrictEqual(last.map((r) => r.fork.full_name), ["alice/tool", "dave/tool", "bob/tool", "carol/tool"]);
  assert.deepStrictEqual(Core.visibleRows(last, false).map((r) => r.fork.owner.login), ["alice", "dave"]);
  assert.strictEqual(Core.visibleRows(last, true).length, 4);
  const alice = last.find((r) => r.fork.owner.login === "alice");
  assert.strictEqual(alice.lastCommit, iso(2));
  assert.strictEqual(alice.ahead, 2);
  const bob = last.find((r) => r.fork.owner.login === "bob");
  assert.strictEqual(bob.unique, false);
  assert.strictEqual(bob.lastCommit, iso(30));
  const dave = last.find((r) => r.fork.owner.login === "dave");
  assert.ok(Core.facts(dave, NOW, "MIT").some((f) => /differs from the original \(MIT\)/.test(f)));
  assert.ok(Core.facts(alice, NOW, "MIT").includes("licence: MIT"));
  assert.ok(Core.facts(last.find((r) => r.neverPushed), NOW, "MIT").some((f) => /no licence/.test(f)));
});

test("loadForks reports the error when GitHub refuses", async () => {
  fakeGithub(() => null);
  const msgs = [];
  await Core.loadForks({ site: null, owner: "o", repo: "r", R, onRows: () => {}, onStatus: (t, e) => msgs.push([t, e]) });
  assert.deepStrictEqual(msgs, [["nope", true]]);
});

test("loadForks checks only the most recently changed forks, up to the limit", async () => {
  const forks = Array.from({ length: 20 }, (_, i) => fork(`u${i}`, { pushed_at: iso(i + 1) }));
  const asked = fakeGithub((p) => (p === "/repos/o/r" ? { default_branch: "main" } : p.startsWith("/repos/o/r/forks") ? forks : { ahead_by: 0, behind_by: 0, commits: [], files: [] }));
  const counts = await Core.loadForks({ site: null, owner: "o", repo: "r", R, limit: 5, onRows: () => {}, onStatus: () => {}, now: NOW });
  const compared = asked.filter((m) => m.path.includes("/compare/")).map((m) => m.path.split("...")[1].split(":")[0]);
  assert.deepStrictEqual(compared.sort(), ["u0", "u1", "u2", "u3", "u4"]);
  assert.strictEqual(counts.notChecked, 15);
});

test("dates read as a date plus how long ago", () => {
  assert.strictEqual(Core.dateAndAge(iso(23), NOW), "12 Nov 2026 (23 days ago)");
  assert.strictEqual(Core.dateAndAge(iso(0), NOW), "5 Dec 2026 (today)");
  assert.strictEqual(Core.dateAndAge(null, NOW), "unknown");
});

test("licences: SPDX ids, none, and unrecognised", () => {
  assert.strictEqual(Core.licenceOf({ license: { spdx_id: "Apache-2.0" } }), "Apache-2.0");
  assert.strictEqual(Core.licenceOf({ license: { spdx_id: "NOASSERTION" } }), "unrecognised");
  assert.strictEqual(Core.licenceOf({}), "none");
  assert.strictEqual(Core.licenceNote("MIT", "MIT").differs, false);
  assert.strictEqual(Core.licenceNote("GPL-3.0", "MIT").differs, true);
  assert.strictEqual(Core.licenceNote("MIT", null).differs, false);
});

test("the panel starts as the icon unless 'open by itself' is on, then as it was left", () => {
  assert.strictEqual(Core.initialPanelState(false, "open"), "minimized");
  assert.strictEqual(Core.initialPanelState(true, undefined), "open");
  assert.strictEqual(Core.initialPanelState(true, "rolled"), "rolled");
  assert.strictEqual(Core.initialPanelState(true, "minimized"), "minimized");
  assert.strictEqual(Core.initialPanelState(true, "bogus"), "open");
});

test("automatic scans hold back when the hourly allowance runs low; clicks always scan", () => {
  assert.deepStrictEqual(Core.scanDecision({ explicit: false, needsToken: false, hasToken: false, rate: null }), { scan: true });
  assert.strictEqual(Core.scanDecision({ explicit: false, hasToken: false, rate: { remaining: 20 } }).reason, "budget");
  assert.strictEqual(Core.scanDecision({ explicit: false, hasToken: false, rate: { remaining: 45 } }).scan, true);
  assert.strictEqual(Core.scanDecision({ explicit: false, hasToken: true, rate: { remaining: 40 } }).scan, false);
  assert.strictEqual(Core.scanDecision({ explicit: true, hasToken: false, rate: { remaining: 2 } }).scan, true);
  assert.strictEqual(Core.scanDecision({ explicit: true, needsToken: true }).reason, "token");
  assert.strictEqual(Core.scanDecision({ explicit: false, hasToken: false, rate: { remaining: 3 }, cachedFresh: true }).scan, true, "remembered answers cost nothing");
});

test("summary says how many were checked, hidden and skipped", () => {
  const s = Core.summary({ checked: 12, total: 40, listed: 100, unique: 3, untouched: 9, neverPushed: 60, notChecked: 28, showUntouched: false });
  assert.match(s, /Checked 12 of 40/);
  assert.match(s, /3 have commits of their own/);
  assert.match(s, /69 untouched copies are hidden/);
  assert.match(s, /28 older ones were not checked/);
});
