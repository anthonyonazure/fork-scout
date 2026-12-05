/* The pattern search page: a plain-language form that builds a GitHub search, shows the generated query before running it,
 * checks patterns on the results here, tests patterns on sample text, and saves searches. Everything from GitHub is
 * inserted as plain text, never as HTML. */
(async function () {
  const S = self.ForkScoutSearch;
  const Hosts = self.ForkScoutHosts;
  const Core = self.ForkScoutCore;
  const Exp = self.ForkScoutExport;
  const $ = (id) => document.getElementById(id);
  const send = (msg) => chrome.runtime.sendMessage(msg).then((r) => r || { ok: false, error: "No answer from fork-scout." },
    () => ({ ok: false, error: "fork-scout is not responding. Reload this page." }));
  let caps = { sites: [{ id: Hosts.GITHUB_ID, web: Hosts.GITHUB.web }] };
  let lastItems = [];
  let lastPlan = null;
  let running = 0;

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) (k === "class" ? (n.className = v) : n.setAttribute(k, v));
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const opt = (value, text) => el("option", { value }, text);
  const link = (href, text) => { const a = el("a", { href: href || "#" }); a.textContent = text; return a; };
  const site = () => caps.sites.find((s) => s.id === $("site").value) || caps.sites[0];

  for (const [k, v] of Object.entries(S.SCOPES)) $("scope").append(opt(k, v));
  for (const [k, v] of Object.entries(S.SORTS)) $("sort").append(opt(k, v));
  for (const h of S.FIELDS.name.hows) $("tHow").append(opt(h, S.HOWS[h]));

  // ------------------------------------------------------------ the form

  function valueInput(field, how, value = "") {
    let input;
    if (field === "stars" || how === "withinDays") input = el("input", { type: "number", min: field === "stars" ? "0" : "1", class: "value", placeholder: field === "stars" ? "for example 10" : "for example 30" });
    else if (how === "since") input = el("input", { type: "date", class: "value" });
    else input = el("input", { type: "text", class: "value", placeholder: field === "language" ? "for example Python" : field === "topics" && how === "is" ? "for example security" : how === "regex" ? "for example ^reddit-.*api$" : "words to look for" });
    input.value = value;
    input.setAttribute("aria-label", "What to look for");
    input.addEventListener("input", updatePlan);
    return input;
  }

  function condRow(c = { field: "name", how: "words", value: "" }) {
    const field = el("select", { "aria-label": "Field" });
    for (const [k, v] of Object.entries(S.FIELDS)) field.append(opt(k, v.label));
    field.value = c.field;
    const how = el("select", { "aria-label": "How to match" });
    const fillHows = (keep) => {
      how.replaceChildren(...S.FIELDS[field.value].hows.map((h) => opt(h, S.HOWS[h])));
      how.value = S.FIELDS[field.value].hows.includes(keep) ? keep : S.FIELDS[field.value].hows[0];
    };
    fillHows(c.how);
    let input = valueInput(field.value, how.value, c.value);
    const test = el("button", { type: "button", class: "secondary small", title: "Try this line on sample text" }, "Test");
    const remove = el("button", { type: "button", class: "secondary small", "aria-label": "Remove this line" }, "Remove");
    const row = el("div", { class: "line cond" }, field, how, input, test, remove);
    const swapInput = () => { const fresh = valueInput(field.value, how.value, input.type === "text" ? input.value : ""); input.replaceWith(fresh); input = fresh; };
    field.addEventListener("change", () => { fillHows(how.value); swapInput(); updatePlan(); });
    how.addEventListener("change", () => { swapInput(); updatePlan(); });
    remove.addEventListener("click", () => { row.remove(); if (!$("conds").children.length) $("conds").append(condRow()); updatePlan(); });
    test.addEventListener("click", () => {
      if (S.FIELDS.name.hows.includes(how.value)) $("tHow").value = how.value;
      else $("tHow").value = "words";
      $("tValue").value = input.value;
      updateTester();
      $("tester").scrollIntoView({ behavior: "smooth" });
      $("tSample").focus();
    });
    row.read = () => ({ field: field.value, how: how.value, value: input.value });
    return row;
  }

  function spec() {
    return { scope: $("scope").value, forksOf: $("forksOf").value.trim(), sort: $("sort").value,
      conditions: [...document.querySelectorAll(".cond")].map((r) => r.read()) };
  }

  function fill(s) {
    $("scope").value = Object.hasOwn(S.SCOPES, s.scope) ? s.scope : "all";
    $("forksOf").value = s.forksOf || "";
    $("sort").value = Object.hasOwn(S.SORTS, s.sort) ? s.sort : "best";
    const conds = Array.isArray(s.conditions) && s.conditions.length ? s.conditions : [{ field: "name", how: "words", value: "" }];
    $("conds").replaceChildren(...conds.filter((c) => S.FIELDS[c.field]).map(condRow));
    updatePlan();
  }

  function updatePlan() {
    $("forksOfWrap").hidden = $("scope").value !== "forksOf";
    const plan = S.buildSearch(spec(), site());
    lastPlan = plan.ok ? plan : null;
    if (!plan.ok) return void $("plan").replaceChildren(el("span", { class: plan.error === "Add at least one thing to look for." ? "muted" : "err" }, plan.error));
    const out = [el("ol", {}, ...plan.steps.map((s) => el("li", {}, s)))];
    if (plan.query) {
      const copy = el("button", { type: "button", class: "secondary small" }, "Copy query");
      copy.addEventListener("click", () => navigator.clipboard.writeText(plan.query).then(() => (copy.textContent = "Copied")));
      out.push(el("div", {}, "GitHub query:", el("code", { class: "query" }, plan.query)), el("div", { class: "line" }, copy, plan.webUrl ? link(plan.webUrl, "Open this query on GitHub") : null));
    }
    if (plan.codeQuery) out.push(el("div", {}, "File contents query:", el("code", { class: "query" }, plan.codeQuery)));
    if (plan.codeWebUrl) out.push(el("div", {}, link(plan.codeWebUrl, "Open in GitHub code search"), el("span", { class: "muted" }, " (can match patterns in file contents; uses your GitHub login in this browser)")));
    for (const w of plan.warnings) out.push(el("div", { class: "warn" }, w));
    for (const l of plan.local) if (l.field === "readme") { out.push(el("div", { class: "muted" }, "README text costs one request per result.")); break; }
    $("plan").replaceChildren(...out);
  }

  // ------------------------------------------------------------ pattern tester

  function updateTester() {
    const m = S.makePattern($("tHow").value, $("tValue").value);
    if (!m.ok) return void $("tResult").replaceChildren(el("span", { class: m.error === "Type something to look for." ? "muted" : "err" }, m.error));
    const r = S.testPattern(m, $("tSample").value);
    const out = [el("div", {}, "Means: ", m.explain, "."), el("div", { class: "muted" }, "Pattern used: ", el("code", {}, m.shown))];
    if (m.warning) out.push(el("div", { class: "warn" }, m.warning));
    if (!$("tSample").value) out.push(el("div", { class: "muted" }, "Paste sample text above to see what matches."));
    else {
      out.push(el("div", { class: r.matched ? "good" : "err" }, r.matched ? `Matches (${r.spans.length} place${r.spans.length === 1 ? "" : "s"} marked below).` : "No match."));
      const sample = el("div", { class: "sample" });
      let at = 0;
      for (const [a, b] of r.spans) {
        if (a < at) continue;
        sample.append(r.text.slice(at, a), el("mark", {}, r.text.slice(a, b)));
        at = b;
      }
      sample.append(r.text.slice(at));
      out.push(sample);
    }
    $("tResult").replaceChildren(...out);
  }
  for (const id of ["tHow", "tValue", "tSample"]) $(id).addEventListener("input", updateTester);

  // ------------------------------------------------------------ running

  const ask = (path) => send({ type: "github-get", site: site().id, path });

  async function readmes(items, limit) {
    const out = new Map();
    const queue = items.slice(0, limit);
    const worker = async () => {
      while (queue.length) {
        const it = queue.shift();
        const r = await ask(`/repos/${it.full_name}/readme`);
        out.set(it.full_name, r.ok ? S.decodeReadme(r.data) : null);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return out;
  }

  function resultRow(it, why, unchecked) {
    const url = Hosts.repoUrl(site(), it.full_name);
    const lic = Core.licenceOf(it);
    const bits = [`${it.stargazers_count || 0} stars`, it.language || null, lic === "none" ? "no licence" : lic === "unrecognised" ? "unrecognised licence" : `licence ${lic}`,
      it.pushed_at ? `updated ${Core.dateAndAge(it.pushed_at)}` : null].filter(Boolean);
    const head = el("div", { class: "head" }, el("strong", {}, link(url, it.full_name)), it.fork ? el("span", { class: "badge" }, "fork") : null,
      unchecked ? el("span", { class: "badge warnb" }, "README not checked") : null);
    const row = el("div", { class: "result" }, head, el("div", { class: "muted" }, bits.join(" · ")));
    if (it.description) row.append(el("div", {}, String(it.description).slice(0, 300)));
    if ((it.topics || []).length) row.append(el("div", { class: "muted" }, `Topics: ${it.topics.slice(0, 12).join(", ")}`));
    if (why.length) row.append(el("div", { class: "muted" }, `Matched: ${why.join("; ")}`));
    return row;
  }

  async function run() {
    updatePlan();
    const plan = lastPlan;
    if (!plan) return;
    const mine = ++running;
    $("results").replaceChildren();
    $("codeResults").replaceChildren();
    $("exportBar").hidden = true;
    $("status").className = "muted";
    $("status").textContent = "Searching...";
    let items = [];
    if (plan.mode === "forksOf") {
      const pages = caps.hasToken ? 3 : 1;
      for (let p = 1; p <= pages; p++) {
        const r = await ask(`${plan.forksPath}${p > 1 ? `&page=${p}` : ""}`);
        if (!r.ok) { $("status").textContent = r.error; $("status").className = "err"; break; }
        items.push(...r.data);
        if (r.data.length < 100) break;
      }
    } else if (plan.apiPath) {
      const r = await ask(plan.apiPath);
      if (!r.ok) { $("status").textContent = r.error; $("status").className = "err"; }
      else items = r.data.items || [];
    }
    if (mine !== running) return;
    const total = items.length;
    const texts = plan.needsReadme ? await readmes(items, S.README_LIMIT) : new Map();
    const kept = [];
    for (const it of items) {
      const readme = plan.needsReadme ? (texts.has(it.full_name) ? texts.get(it.full_name) : undefined) : undefined;
      if (S.failedChecks(plan.local, it, readme).length) continue;
      kept.push({ it, unchecked: plan.needsReadme && readme === undefined });
    }
    if (mine !== running) return;
    lastItems = kept.map((k) => k.it);
    const passed = plan.local.map((l) => l.label);
    if (plan.query) passed.unshift("GitHub's search");
    $("results").replaceChildren(...kept.map((k) => resultRow(k.it, passed, k.unchecked)));
    if (plan.mode === "forksOf" || plan.apiPath) {
      $("status").className = $("status").className === "err" ? "err" : "muted";
      if ($("status").className !== "err") {
        $("status").textContent = `${total} ${plan.mode === "forksOf" ? "forks listed" : "results from GitHub"}${plan.local.length ? `, ${kept.length} kept after the checks done here` : ""}.`;
      }
      $("exportBar").hidden = !kept.length;
    } else $("status").textContent = "";

    if (plan.codePath) {
      if (!caps.hasToken) {
        $("codeResults").replaceChildren(el("h3", {}, "File contents"), el("p", { class: "muted" }, `Searching file contents through fork-scout needs a reading token for ${site().id} (add one in Settings). `,
          plan.codeWebUrl ? link(plan.codeWebUrl, "Or open it in GitHub code search") : null));
      } else {
        const r = await ask(plan.codePath);
        if (mine !== running) return;
        const box = [el("h3", {}, "File contents")];
        if (!r.ok) box.push(el("p", { class: "err" }, r.error));
        else {
          box.push(el("p", { class: "muted" }, `${r.data.total_count || 0} matching files (showing up to 30). GitHub's file search mostly skips forks.`));
          for (const f of r.data.items || []) {
            const repoName = f.repository && f.repository.full_name;
            const fileUrl = typeof f.html_url === "string" && f.html_url.startsWith(`${site().web}/`) ? f.html_url : Hosts.repoUrl(site(), repoName);
            const frag = (f.text_matches || []).map((t) => t.fragment).filter(Boolean)[0];
            box.push(el("div", { class: "result" }, el("div", { class: "head" }, el("strong", {}, link(Hosts.repoUrl(site(), repoName), repoName || "?")), link(fileUrl, f.path || f.name || "file")),
              frag ? el("div", { class: "sample" }, String(frag).slice(0, 400)) : null));
          }
        }
        $("codeResults").replaceChildren(...box);
      }
    }
  }

  // ------------------------------------------------------------ saved searches

  async function drawSaved() {
    const { savedSearches } = await chrome.storage.local.get("savedSearches");
    const list = Array.isArray(savedSearches) ? savedSearches : [];
    if (!list.length) return void $("savedList").replaceChildren("None yet. Build a search and press \"Save this search\".");
    $("savedList").replaceChildren(...list.map((s) => {
      const load = el("button", { type: "button", class: "secondary small" }, "Load");
      load.addEventListener("click", () => { if (s.spec.site) $("site").value = s.spec.site; fill(s.spec); });
      const go = el("button", { type: "button", class: "secondary small" }, "Run");
      go.addEventListener("click", () => { if (s.spec.site) $("site").value = s.spec.site; fill(s.spec); run(); });
      const del = el("button", { type: "button", class: "secondary small" }, "Delete");
      del.addEventListener("click", async () => {
        const fresh = ((await chrome.storage.local.get("savedSearches")).savedSearches || []).filter((x) => x.name !== s.name);
        await chrome.storage.local.set({ savedSearches: fresh });
        drawSaved();
      });
      const what = (s.spec.conditions || []).map(S.describe).join("; ");
      return el("div", { class: "line" }, el("strong", {}, s.name), el("span", { class: "muted" }, what.slice(0, 160)), el("span", { class: "grow" }), load, go, del);
    }));
  }

  $("saveBtn").addEventListener("click", () => { $("saveWrap").hidden = false; $("saveName").focus(); });
  $("saveGo").addEventListener("click", async () => {
    const { savedSearches } = await chrome.storage.local.get("savedSearches");
    const out = S.saveSearch(savedSearches, $("saveName").value, { ...spec(), site: site().id });
    if (!out.ok) return void ($("saveMsg").textContent = out.error);
    await chrome.storage.local.set({ savedSearches: out.list });
    $("saveWrap").hidden = true;
    $("saveMsg").textContent = `Saved as "${out.list[0].name}".`;
    drawSaved();
  });

  // ------------------------------------------------------------ export

  function download(name, text, type) {
    const href = URL.createObjectURL(new Blob([text], { type }));
    const a = el("a", { href, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 2000);
  }
  $("csv").addEventListener("click", () => download(Exp.fileName(["search", site().id === Hosts.GITHUB_ID ? "" : site().id], "csv"), "﻿" + Exp.toCsv(Exp.searchTable(lastItems, site().web)), "text/csv;charset=utf-8"));
  $("md").addEventListener("click", () => download(Exp.fileName(["search", site().id === Hosts.GITHUB_ID ? "" : site().id], "md"),
    Exp.searchMarkdown(lastItems, { site: site().id, web: site().web, query: lastPlan ? lastPlan.query : "" }), "text/markdown;charset=utf-8"));

  // ------------------------------------------------------------ wiring

  $("addCond").addEventListener("click", () => { $("conds").append(condRow()); updatePlan(); });
  for (const id of ["scope", "sort", "site"]) $(id).addEventListener("change", updatePlan);
  $("forksOf").addEventListener("input", updatePlan);
  $("run").addEventListener("click", run);
  $("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("forksBtn").addEventListener("click", () => {
    const q = new URLSearchParams({ site: site().id });
    if ($("forksOf").value.trim()) q.set("repo", $("forksOf").value.trim());
    location.href = `results.html?${q}`;
  });
  $("site").addEventListener("change", async () => { const c = await send({ type: "capabilities", site: $("site").value }); if (c.ok) caps = c; updatePlan(); });

  const params = new URLSearchParams(location.search);
  const c = await send({ type: "capabilities", site: params.get("site") || Hosts.GITHUB_ID });
  if (c.ok) caps = c;
  $("site").replaceChildren(...caps.sites.map((s) => opt(s.id, s.id)));
  $("site").value = caps.site || Hosts.GITHUB_ID;
  $("siteWrap").hidden = caps.sites.length < 2;
  const forksOf = params.get("forksOf");
  fill(forksOf ? { scope: "forksOf", forksOf, conditions: [{ field: "readme", how: "words", value: "" }] } : { scope: "all", conditions: [] });
  updateTester();
  drawSaved();
})();
