// The pattern search builder: plain-language patterns, the "test this pattern" box, and the query it generates.
const test = require("node:test");
const assert = require("node:assert");
const S = require("../searchlib.js");
const Policy = require("../policy.js");

const site = { id: "github.com", web: "https://github.com" };
const NOW = Date.parse("2026-12-05T12:00:00Z");
const m = (how, v) => S.makePattern(how, v);

test("words: all of them, any order, any capitals", () => {
  const p = m("words", "reddit api");
  assert.ok(S.matches(p, "An API client for Reddit"));
  assert.ok(!S.matches(p, "A Reddit bot"));
});
test("phrase: in order, spacing does not matter", () => {
  assert.ok(S.matches(m("phrase", "rate limit"), "handles the rate   limit"));
  assert.ok(!S.matches(m("phrase", "rate limit"), "limit the rate"));
});
test("anyword, starts, ends", () => {
  assert.ok(S.matches(m("anyword", "gitlab bitbucket"), "Works with Bitbucket"));
  assert.ok(S.matches(m("starts", "awesome-"), "awesome-python"));
  assert.ok(!S.matches(m("starts", "awesome-"), "my-awesome-list"));
  assert.ok(S.matches(m("ends", "-cli"), "fork-scout-cli"));
});
test("wholeword does not match inside a longer word", () => {
  assert.ok(S.matches(m("wholeword", "cat"), "a cat sat"));
  assert.ok(!S.matches(m("wholeword", "cat"), "concatenate"));
  assert.ok(S.matches(m("wholeword", "c++"), "written in c++ today"));
});
test("special characters in plain choices are matched literally", () => {
  assert.ok(S.matches(m("words", "a.b"), "a.b"));
  assert.ok(!S.matches(m("words", "a.b"), "axb"));
});
test("regex: works, explains mistakes, warns about slow shapes", () => {
  assert.ok(S.matches(m("regex", "^re(d|t)dit"), "reddit-tool"));
  const bad = m("regex", "(unclosed");
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /mistake/);
  assert.ok(m("regex", "(a+)+$").warning);
  assert.ok(!m("regex", "a+b").warning);
  assert.strictEqual(m("regex", "x".repeat(400)).ok, false);
  assert.strictEqual(m("words", "  ").ok, false);
});
test("testPattern marks where it matched", () => {
  const r = S.testPattern(m("words", "fork scan"), "fork-scout can scan a fork");
  assert.ok(r.matched);
  assert.deepStrictEqual(r.spans.map(([a, b]) => r.text.slice(a, b)), ["fork", "scan", "fork"]);
  assert.strictEqual(S.testPattern(m("words", "zzz"), "nothing").matched, false);
});

test("build: words, language, stars and dates become a GitHub query", () => {
  const p = S.buildSearch({ scope: "all", conditions: [
    { field: "name", how: "words", value: "reddit" }, { field: "language", how: "is", value: "Python" },
    { field: "stars", how: "atleast", value: "5" }, { field: "updated", how: "withinDays", value: "30" }] }, site, NOW);
  assert.ok(p.ok);
  assert.strictEqual(p.query, "reddit in:name language:Python stars:>=5 pushed:>=2026-11-05 fork:true");
  assert.ok(Policy.isAllowedOwnPageGet(p.apiPath), p.apiPath);
  assert.ok(!Policy.isAllowedGet(p.apiPath), "search is not available to GitHub pages");
  assert.strictEqual(p.local.length, 1, "the name words are double-checked here, since in: covers several fields at once");
  assert.strictEqual(p.webUrl, `https://github.com/search?q=${encodeURIComponent(p.query)}&type=repositories`);
});
test("build: patterns are checked here, not sent to GitHub", () => {
  const p = S.buildSearch({ scope: "forks", conditions: [{ field: "topics", how: "is", value: "Web Scraping" }, { field: "description", how: "regex", value: "api\\s+client" }] }, site, NOW);
  assert.strictEqual(p.query, "topic:web-scraping fork:only");
  assert.ok(!p.query.includes("client"));
  assert.strictEqual(p.local.length, 1);
  assert.ok(p.local[0].test({ description: "An API  client" }));
});
test("build: scopes, star ranges, multi-word languages and sorting", () => {
  const p = S.buildSearch({ scope: "originals", sort: "stars", conditions: [{ field: "stars", how: "atleast", value: "10" }, { field: "stars", how: "atmost", value: "100" },
    { field: "language", how: "is", value: "Jupyter Notebook" }] }, site, NOW);
  assert.strictEqual(p.query, 'language:"Jupyter Notebook" stars:10..100');
  assert.match(p.apiPath, /&sort=stars$/);
  assert.ok(Policy.isAllowedOwnPageGet(p.apiPath), p.apiPath);
});
test("build: refuses a search with nothing for GitHub to narrow on", () => {
  const p = S.buildSearch({ scope: "all", conditions: [{ field: "name", how: "regex", value: "^x" }] }, site, NOW);
  assert.strictEqual(p.ok, false);
  assert.strictEqual(S.buildSearch({ scope: "all", conditions: [] }, site).ok, false);
  assert.strictEqual(S.buildSearch({ scope: "all", conditions: [{ field: "stars", how: "atleast", value: "many" }] }, site).ok, false);
});
test("build: README patterns need README text, words go to GitHub", () => {
  const words = S.buildSearch({ scope: "all", conditions: [{ field: "readme", how: "phrase", value: "rate limit" }] }, site, NOW);
  assert.strictEqual(words.query, '"rate limit" in:readme fork:true');
  assert.strictEqual(words.needsReadme, false);
  const pat = S.buildSearch({ scope: "all", conditions: [{ field: "language", how: "is", value: "Go" }, { field: "readme", how: "wholeword", value: "proxy" }] }, site, NOW);
  assert.strictEqual(pat.needsReadme, true);
  assert.ok(pat.steps.some((s) => /first 20/.test(s)));
});
test("build: file contents use code search, patterns only via GitHub's own code search", () => {
  const p = S.buildSearch({ scope: "all", conditions: [{ field: "code", how: "words", value: "subprocess shell" }, { field: "language", how: "is", value: "Python" }] }, site, NOW);
  assert.strictEqual(p.codeQuery, "subprocess shell language:Python fork:true");
  assert.ok(Policy.isAllowedOwnPageGet(p.codePath), p.codePath);
  assert.strictEqual(Policy.acceptFor(p.codePath), "application/vnd.github.text-match+json");
  const r = S.buildSearch({ scope: "all", conditions: [{ field: "code", how: "regex", value: "eval\\(atob" }] }, site, NOW);
  assert.strictEqual(r.ok, false, "nothing GitHub's search service can run");
  const r2 = S.buildSearch({ scope: "all", conditions: [{ field: "code", how: "regex", value: "eval\\(atob" }, { field: "name", how: "words", value: "x" }] }, site, NOW);
  assert.ok(r2.codeWebUrl.startsWith("https://github.com/search?q="));
  assert.ok(decodeURIComponent(r2.codeWebUrl).includes("/eval\\(atob/"));
  assert.ok(r2.warnings.length);
});
test("build: forks of one repository are listed and checked here", () => {
  const p = S.buildSearch({ scope: "forksOf", forksOf: "octo/tool", conditions: [{ field: "description", how: "words", value: "proxy" }, { field: "stars", how: "atleast", value: "2" },
    { field: "code", how: "words", value: "x" }] }, site, NOW);
  assert.strictEqual(p.mode, "forksOf");
  assert.strictEqual(p.forksPath, "/repos/octo/tool/forks?sort=newest&per_page=100");
  assert.ok(Policy.isAllowedGet(p.forksPath));
  assert.strictEqual(p.local.length, 2);
  assert.ok(p.warnings.some((w) => /File contents/.test(w)));
  const repo = { name: "tool", description: "adds a proxy", stargazers_count: 3, topics: [] };
  assert.deepStrictEqual(S.failedChecks(p.local, repo), []);
  assert.strictEqual(S.failedChecks(p.local, { ...repo, stargazers_count: 1 }).length, 1);
  assert.strictEqual(S.buildSearch({ scope: "forksOf", forksOf: "", conditions: [{ field: "name", how: "words", value: "x" }] }, site).ok, false);
});
test("failedChecks skips README checks when the README was not read, and fails them when it could not be", () => {
  const p = S.buildSearch({ scope: "forksOf", forksOf: "o/r", conditions: [{ field: "readme", how: "words", value: "proxy" }] }, site);
  assert.deepStrictEqual(S.failedChecks(p.local, {}, undefined), []);
  assert.strictEqual(S.failedChecks(p.local, {}, null).length, 1);
  assert.deepStrictEqual(S.failedChecks(p.local, {}, "A proxy server"), []);
});
test("decodeReadme reads GitHub's base64 text, including non-English letters", () => {
  const text = "Héllo wörld ✓";
  const data = { encoding: "base64", content: Buffer.from(text, "utf8").toString("base64").replace(/(.{10})/g, "$1\n") };
  assert.strictEqual(S.decodeReadme(data), text);
  assert.strictEqual(S.decodeReadme({ encoding: "none", content: "x" }), null);
  assert.strictEqual(S.decodeReadme(null), null);
});
test("saved searches: named, newest first, no duplicates", () => {
  let r = S.saveSearch([], "  Reddit forks ", { scope: "all" }, 1);
  assert.ok(r.ok);
  r = S.saveSearch(r.list, "Other", { scope: "forks" }, 2);
  r = S.saveSearch(r.list, "Reddit forks", { scope: "originals" }, 3);
  assert.deepStrictEqual(r.list.map((s) => [s.name, s.spec.scope]), [["Reddit forks", "originals"], ["Other", "forks"]]);
  assert.strictEqual(S.saveSearch([], "", {}).ok, false);
});
