/* The pattern search builder: turns a simple form into a GitHub search, plus the checks GitHub cannot do itself.
 * GitHub's search takes words and filters (language, stars, dates), not patterns. So patterns (regular expressions)
 * are checked here, on the results GitHub sends back. Pure functions only, so the form and the tests share them. */
(function (root) {
  const TEXT_HOWS = ["words", "phrase", "anyword", "starts", "ends", "wholeword", "regex"];
  const FIELDS = {
    name: { label: "Name", hows: TEXT_HOWS },
    description: { label: "Description", hows: TEXT_HOWS },
    readme: { label: "README text", hows: TEXT_HOWS },
    topics: { label: "Topics (tags)", hows: ["is", "anyword", "regex"] },
    language: { label: "Language", hows: ["is"] },
    stars: { label: "Stars", hows: ["atleast", "atmost"] },
    updated: { label: "Last updated", hows: ["withinDays", "since"] },
    code: { label: "File contents", hows: ["words", "phrase", "regex"] },
  };
  const HOWS = {
    words: "has all of these words", phrase: "has this exact phrase", anyword: "has any of these words",
    starts: "starts with", ends: "ends with", wholeword: "has this whole word",
    regex: "matches a pattern (regular expression)", is: "is", atleast: "is at least", atmost: "is at most",
    withinDays: "in the last (days)", since: "on or after (date)",
  };
  const SCOPES = {
    all: "Repositories and forks on this site",
    forks: "Only forks on this site",
    originals: "Only original repositories (no forks)",
    forksOf: "Forks of one repository",
  };
  const SORTS = { best: "Best match", stars: "Most stars", updated: "Recently updated" };
  const README_LIMIT = 20; // README text costs one request per result, so only the first results are checked
  const TEXT_CAP = 100000;
  const MAX_PATTERN = 300;
  const DAY = 86400000;

  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const words = (s) => String(s || "").trim().split(/\s+/).filter(Boolean);
  const quote = (w) => `"${w}"`;
  const err = (error) => ({ ok: false, error });

  /** Patterns that can take a very long time on some text, like (a+)+ */
  const looksSlow = (src) => /\((?:[^()\\]|\\.)*[*+}](?:[^()\\]|\\.)*\)[*+{]/.test(src);

  /**
   * Turns a plain-language choice into a matcher: { ok, all: [RegExp], highlight: RegExp, shown, explain, warning }.
   * Every RegExp in `all` must match. `highlight` marks what matched, for the test box.
   */
  function makePattern(how, value) {
    const text = String(value == null ? "" : value).trim();
    if (!text) return err("Type something to look for.");
    const ws = words(text);
    const one = (src, explain) => ({ ok: true, all: [new RegExp(src, "i")], highlight: new RegExp(src, "gi"), shown: `/${src}/i`, explain });
    switch (how) {
      case "words":
      case "is":
        if (ws.length === 1) return one(esc(ws[0]), `contains ${quote(ws[0])}, any capitals`);
        return {
          ok: true, all: ws.map((w) => new RegExp(esc(w), "i")), highlight: new RegExp(ws.map(esc).join("|"), "gi"),
          shown: ws.map((w) => `/${esc(w)}/i`).join(" and "), explain: `contains all of ${ws.map(quote).join(", ")}, in any order, any capitals`,
        };
      case "phrase": return one(ws.map(esc).join("\\s+"), `contains the phrase ${quote(ws.join(" "))}, any capitals and spacing`);
      case "anyword": return one(`(?:${ws.map(esc).join("|")})`, `contains at least one of ${ws.map(quote).join(", ")}`);
      case "starts": return one(`^${esc(text)}`, `starts with ${quote(text)}`);
      case "ends": return one(`${esc(text)}$`, `ends with ${quote(text)}`);
      case "wholeword": return one(`(?<![\\w])${esc(text)}(?![\\w])`, `has ${quote(text)} as a whole word, not inside a longer word`);
      case "regex": {
        if (text.length > MAX_PATTERN) return err(`Patterns are limited to ${MAX_PATTERN} characters.`);
        let re;
        try { re = new RegExp(text, "i"); } catch (e) { return err(`This pattern has a mistake: ${String(e.message).replace(/^Invalid regular expression: /, "")}`); }
        const out = { ok: true, all: [re], highlight: new RegExp(text, "gi"), shown: `/${text}/i`, explain: "matches your pattern, any capitals" };
        if (looksSlow(text)) out.warning = "This pattern repeats a repeated part, which can be very slow on some text. Consider simplifying it.";
        return out;
      }
      default: return err("Choose how to match.");
    }
  }

  const clip = (text) => String(text == null ? "" : text).slice(0, TEXT_CAP);
  /** True when every part of the matcher is found in the text. */
  const matches = (m, text) => m.all.every((re) => { re.lastIndex = 0; return re.test(clip(text)); });

  /** For the "test this pattern" box: does it match, and where. Spans are [start, end] pairs into the (capped) text. */
  function testPattern(m, sample) {
    const text = clip(sample);
    const spans = [];
    if (matches(m, text)) {
      for (const hit of text.matchAll(m.highlight)) {
        if (hit[0].length) spans.push([hit.index, hit.index + hit[0].length]);
        if (spans.length >= 200) break;
      }
    }
    return { matched: matches(m, text), spans, text };
  }

  const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
  const describe = (c) => `${(FIELDS[c.field] || {}).label || c.field} ${HOWS[c.how] || c.how} ${c.how === "words" || c.how === "anyword" ? words(c.value).join(", ") : String(c.value).trim()}`;

  /** Reads one condition's number or date. Returns { ok, value } or an error. */
  function readValue(c, now) {
    const v = String(c.value == null ? "" : c.value).trim();
    if (c.field === "stars") {
      if (!/^\d{1,9}$/.test(v)) return err("Stars must be a whole number.");
      return { ok: true, value: Number(v) };
    }
    if (c.field === "updated") {
      if (c.how === "withinDays") {
        if (!/^\d{1,5}$/.test(v) || Number(v) < 1) return err("Type how many days, like 30.");
        return { ok: true, value: isoDate(now - Number(v) * DAY) };
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) return err("Pick a date.");
      return { ok: true, value: v };
    }
    return { ok: true, value: v };
  }

  /** A check done here on each result. `test(repo, readme)` gets a GitHub repository object and its README text. */
  function localCheck(c, value, m) {
    const label = describe(c);
    switch (c.field) {
      case "name": return { label, field: "name", test: (r) => matches(m, r.name || "") };
      case "description": return { label, field: "description", test: (r) => matches(m, r.description || "") };
      case "readme": return { label, field: "readme", test: (r, readme) => readme != null && matches(m, readme) };
      case "topics": return { label, field: "topics", test: (r) => (r.topics || []).some((t) => matches(m, t)) };
      case "language": return { label, field: "language", test: (r) => String(r.language || "").toLowerCase() === value.toLowerCase() };
      case "stars": return { label, field: "stars", test: (r) => (c.how === "atleast" ? r.stargazers_count >= value : r.stargazers_count <= value) };
      case "updated": return { label, field: "updated", test: (r) => !!r.pushed_at && r.pushed_at.slice(0, 10) >= value };
      default: return null;
    }
  }

  const qualifierValue = (v) => (/\s/.test(v) ? `"${v}"` : v);

  /**
   * Builds everything the search page needs from the form.
   * spec: { scope, forksOf, sort, conditions: [{ field, how, value }] }; site: { web }.
   * Returns { ok, mode, query, apiPath, forksPath, codeQuery, codePath, codeWebUrl, webUrl, local, needsReadme, steps, warnings }.
   */
  function buildSearch(spec, site, now = Date.now()) {
    const scope = Object.hasOwn(SCOPES, spec && spec.scope) ? spec.scope : "all";
    const conditions = (spec && Array.isArray(spec.conditions) ? spec.conditions : []).filter((c) => c && String(c.value == null ? "" : c.value).trim());
    if (!conditions.length) return err("Add at least one thing to look for.");
    const local = [];
    const warnings = [];
    const terms = [];
    const inFields = new Set();
    const quals = [];
    const codeTerms = [];
    let codePattern = null;
    let needsReadme = false;
    let starsMin = null;
    let starsMax = null;
    let pushedFrom = null;
    const forksOf = scope === "forksOf";

    for (const c of conditions) {
      const field = FIELDS[c.field];
      if (!field || !field.hows.includes(c.how)) return err(`"${c.field}" cannot be matched that way.`);
      const read = readValue(c, now);
      if (!read.ok) return err(`${field.label}: ${read.error}`);
      const isText = ["name", "description", "readme", "topics", "code"].includes(c.field);
      const m = isText ? makePattern(c.how, c.value) : null;
      if (m && !m.ok) return err(`${field.label}: ${m.error}`);
      if (m && m.warning) warnings.push(`${field.label}: ${m.warning}`);
      const plainWords = c.how === "words" || c.how === "phrase";

      if (c.field === "code") {
        if (forksOf) { warnings.push("File contents cannot be searched across the forks of one repository, so that line was left out. Use the fork scan for what each fork changed."); continue; }
        if (c.how === "regex") codePattern = String(c.value).trim();
        else codeTerms.push(c.how === "phrase" ? quote(words(c.value).join(" ")) : words(c.value).join(" "));
        continue;
      }
      if (forksOf) { local.push(localCheck(c, read.value, m)); if (c.field === "readme") needsReadme = true; continue; }

      // Repository search: send GitHub what it understands; check the rest here.
      if (["name", "description", "readme"].includes(c.field)) {
        if (plainWords) {
          terms.push(c.how === "phrase" ? quote(words(c.value).join(" ")) : words(c.value).join(" "));
          inFields.add(c.field);
          if (c.field !== "readme") local.push(localCheck(c, read.value, m)); // GitHub's "in:" covers all listed fields at once
        } else {
          local.push(localCheck(c, read.value, m));
          if (c.field === "readme") needsReadme = true;
        }
      } else if (c.field === "topics") {
        if (c.how === "is") quals.push(`topic:${String(c.value).trim().toLowerCase().replace(/\s+/g, "-")}`);
        else local.push(localCheck(c, read.value, m));
      } else if (c.field === "language") quals.push(`language:${qualifierValue(read.value)}`);
      else if (c.field === "stars") { if (c.how === "atleast") starsMin = Math.max(starsMin ?? 0, read.value); else starsMax = Math.min(starsMax ?? Infinity, read.value); }
      else if (c.field === "updated") pushedFrom = pushedFrom && pushedFrom > read.value ? pushedFrom : read.value;
    }

    if (forksOf) {
      const m = /^\s*([\w.-]+)\/([\w.-]+?)\s*$/.exec(String(spec.forksOf || ""));
      if (!m) return err("Type the repository whose forks you want to search, like owner/name.");
      const steps = [`List the forks of ${m[1]}/${m[2]} (up to 100, newest first).`];
      if (local.length) steps.push(`Keep only forks where: ${local.map((l) => l.label).join("; ")}.`);
      if (needsReadme) steps.push(`README text is read for the first ${README_LIMIT} forks only (one request each).`);
      return { ok: true, mode: "forksOf", query: "", apiPath: null, forksPath: `/repos/${m[1]}/${m[2]}/forks?sort=newest&per_page=100`,
        codeQuery: "", codePath: null, codeWebUrl: null, webUrl: null, local, needsReadme, steps, warnings };
    }

    if (starsMin != null && starsMax != null) quals.push(`stars:${starsMin}..${starsMax}`);
    else if (starsMin != null) quals.push(`stars:>=${starsMin}`);
    else if (starsMax != null) quals.push(`stars:<=${starsMax}`);
    if (pushedFrom) quals.push(`pushed:>=${pushedFrom}`);
    const narrowing = terms.length + quals.length;
    if (scope === "all") quals.push("fork:true");
    if (scope === "forks") quals.push("fork:only");
    if (terms.length) quals.unshift(`in:${[...inFields].join(",")}`);
    const query = [...terms, ...quals].join(" ");

    let codeQuery = "";
    let codePath = null;
    let codeWebUrl = null;
    if (codeTerms.length || codePattern) {
      const codeQuals = quals.filter((q) => /^(language|fork):/.test(q));
      if (codeTerms.length) {
        codeQuery = [...codeTerms, ...codeQuals].join(" ");
        codePath = `/search/code?q=${encodeURIComponent(codeQuery)}&per_page=30`;
      }
      codeWebUrl = `${site.web}/search?q=${encodeURIComponent([...codeTerms, ...(codePattern ? [`/${codePattern}/`] : []), ...codeQuals.filter((q) => !q.startsWith("fork:"))].join(" "))}&type=code`;
      if (codePattern) warnings.push("GitHub's search service cannot match file contents against a pattern. Use the \"Open in GitHub code search\" link, which can, using your GitHub login in this browser.");
    }

    if (!narrowing && !codeQuery) {
      return err("Add at least one word, topic, language, star count or date for GitHub to search on. Patterns are then checked on what GitHub finds.");
    }
    const sort = Object.hasOwn(SORTS, spec.sort) && spec.sort !== "best" ? `&sort=${spec.sort}` : "";
    const steps = [];
    if (narrowing) steps.push(`GitHub searches repositories for: ${query}`);
    if (local.length) steps.push(`Then this page keeps only results where: ${local.map((l) => l.label).join("; ")}.`);
    if (needsReadme) steps.push(`README text is read for the first ${README_LIMIT} results only (one request each).`);
    if (codeQuery) steps.push(`GitHub searches file contents for: ${codeQuery} (needs a token for this site).`);
    return {
      ok: true, mode: "search", query: narrowing ? query : "",
      apiPath: narrowing ? `/search/repositories?q=${encodeURIComponent(query)}&per_page=50${sort}` : null,
      forksPath: null, codeQuery, codePath, codeWebUrl,
      webUrl: narrowing ? `${site.web}/search?q=${encodeURIComponent(query)}&type=repositories` : null,
      local, needsReadme, steps, warnings,
    };
  }

  /** Which local checks a repository fails (empty means it passes). README checks are skipped when readme is undefined. */
  function failedChecks(local, repo, readme) {
    return local.filter((l) => !(l.field === "readme" && readme === undefined) && !l.test(repo, readme));
  }

  /** README text from GitHub's answer (base64), or null. */
  function decodeReadme(data) {
    if (!data || typeof data.content !== "string" || data.encoding !== "base64") return null;
    try {
      const bin = atob(data.content.replace(/\s+/g, ""));
      const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      return clip(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
    } catch (e) { return null; }
  }

  /** Keeps saved searches tidy: a name, a spec, newest first, at most 50, names unique. */
  function saveSearch(list, name, spec, now = Date.now()) {
    const clean = String(name || "").trim().slice(0, 80);
    if (!clean) return err("Give the search a name.");
    const rest = (Array.isArray(list) ? list : []).filter((s) => s && s.name !== clean);
    return { ok: true, list: [{ name: clean, spec: JSON.parse(JSON.stringify(spec)), savedAt: now }, ...rest].slice(0, 50) };
  }

  const api = { FIELDS, HOWS, SCOPES, SORTS, README_LIMIT, makePattern, matches, testPattern, buildSearch, failedChecks, decodeReadme,
    saveSearch, describe, looksSlow };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutSearch = api;
})(typeof self !== "undefined" ? self : this);
