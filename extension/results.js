/* The full results page: ranked forks with scan details, optional AI review (after showing exactly what will be sent),
 * optional forking after a confirmation that names the site, account and request, exports, saved scans and release alerts.
 * All text that comes from a fork or from the AI is inserted as plain text, never as HTML. */
(async function () {
  const Scan = self.ForkScoutScan;
  const Core = self.ForkScoutCore;
  const Hosts = self.ForkScoutHosts;
  const Exp = self.ForkScoutExport;
  const $ = (id) => document.getElementById(id);
  const send = (msg) => chrome.runtime.sendMessage(msg).then((r) => r || { ok: false, error: "No answer from fork-scout." },
    () => ({ ok: false, error: "fork-scout is not responding. Reload this page." }));
  const R = Scan.prepare(await (await fetch("rules.json")).json());
  let caps = { sites: [{ id: Hosts.GITHUB_ID, web: Hosts.GITHUB.web }] };
  let current = null; // { site, web, owner, repo, rows, counts, done, seq }
  let cards = new Map();
  let showUntouched = false;
  let combinePicks = new Set(); // forks ticked for combining
  function drawCombineButton() {
    const b = $("combineBtn");
    b.textContent = `Combine selected (${combinePicks.size})...`;
    b.disabled = combinePicks.size === 0;
    b.title = combinePicks.size ? "Copy the chosen forks' changes onto one new branch of your own fork" : "Tick the forks to combine first";
  }
  let seq = 0;

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) (k === "class" ? (n.className = v) : n.setAttribute(k, v));
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  /** A normal link: same tab on click, new tab with Cmd, Ctrl or the middle button. */
  const link = (href, text) => { const a = el("a", { href: href || "#" }); a.textContent = text; return a; };
  const btn = (text, cls = "secondary small") => el("button", { type: "button", class: cls }, text);
  const siteRecords = () => caps.sites.map((s) => ({ id: s.id, web: s.web }));
  const siteId = () => ($("site").value || Hosts.GITHUB_ID);
  /** What the loaded repo's site allows (its API address, tokens, AI switch). Picking another site in the dropdown
   * does not change it, so a fork card and its confirmation always describe the site the fork is on. */
  const cc = () => (current && current.caps) || caps;

  // ------------------------------------------------------------ capabilities and the site picker

  async function refreshCaps(id = siteId()) {
    const c = await send({ type: "capabilities", site: id });
    if (!c.ok) return;
    caps = c;
    if (current && current.site === c.site) current.caps = c;
    const pick = $("site");
    const keep = pick.value || c.site;
    pick.replaceChildren(...c.sites.map((s) => el("option", { value: s.id }, s.id)));
    pick.value = c.sites.some((s) => s.id === keep) ? keep : c.site;
    pick.hidden = c.sites.length < 2;
    const model = self.ForkScoutPolicy.MODELS.find((m) => m.id === c.model);
    const chips = [
      el("span", { class: "chip on" }, "Pattern scan: always on"),
      el("span", { class: c.hasToken ? "chip on" : "chip" }, c.hasToken ? `Reading token: set for ${c.site}` : c.site === Hosts.GITHUB_ID ? "Reading token: none (about 60 requests an hour)" : `Reading token: needed for ${c.site}`),
      el("span", { class: c.aiOn ? "chip on" : "chip" }, c.aiOn ? `AI review: on (${model ? model.label : c.model})` : !c.aiKey ? "AI review: off, add a key in Settings" : `AI review: off for ${c.site}`),
      el("span", { class: c.canFork ? "chip on" : "chip" }, c.canFork ? "Forking: on, asks you each time" : "Forking: off, add a token in Settings"),
    ];
    if (c.rate) chips.push(el("span", { class: "chip" }, `${c.rate.remaining} GitHub requests left this hour`));
    $("modes").replaceChildren(...chips);
  }

  // ------------------------------------------------------------ fork cards

  function badge(verdict) {
    const [cls, text] = verdict === "DO NOT FORK" ? ["bad", "Serious flags"]
      : verdict === "REVIEW BEFORE FORKING" ? ["check", "Check before copying"] : ["ok", "No red flags found"];
    return el("span", { class: `badge ${cls}` }, text);
  }
  const aiBadge = (v) => el("span", { class: `badge ${v === "clear" ? "ok" : v === "concerns" ? "check" : "bad"}` }, `AI: ${v}`);
  const upLicence = () => current && current.counts && current.counts.upstreamLicence;

  function aiBox(row) {
    if (row.aiError) return el("div", { class: "err" }, row.aiError);
    if (!row.ai) return null;
    const a = row.ai;
    const box = el("div", { class: "ai" }, el("h3", {}, "AI review ", aiBadge(a.verdict)), el("div", { class: "muted" }, `Model: ${a.model}. Pattern scan plus AI review.`));
    if (a.summary) box.append(el("p", {}, a.summary));
    if (a.why_better) box.append(el("div", {}, el("strong", {}, "Why it might be better: "), a.why_better));
    if (a.catch) box.append(el("div", {}, el("strong", {}, "Catch: "), a.catch));
    if (a.concerns.length) {
      const ul = el("ul");
      a.concerns.forEach((c) => ul.append(el("li", {}, `${c.file}${c.line ? ":" + c.line : ""} ${c.issue}`.trim())));
      box.append(el("div", {}, el("strong", {}, "Concerns:")), ul);
    }
    return box;
  }

  function card(row) {
    const f = row.fork;
    const url = Hosts.repoUrl({ web: current.web }, f.full_name);
    const head = el("div", { class: "head" }, el("strong", {}, link(url, f.full_name)),
      row.unique ? badge(row.scan.verdict) : el("span", { class: "badge copytag" }, "Untouched copy"));
    const lic = Core.licenceNote(f.licence, upLicence());
    if (lic.differs) head.append(el("span", { class: "badge check" }, "Licence differs"));
    const c = el("div", { class: row.unique ? "card" : "card copy" }, head, el("div", { class: "muted" }, Core.facts(row, Date.now(), upLicence()).join(" · ")));
    if (!row.unique) return c;
    // A tick box to choose this fork for combining (only forks with commits of their own can contribute anything).
    const pickBox = el("input", { type: "checkbox", "aria-label": `Choose ${f.full_name} to combine` });
    pickBox.checked = combinePicks.has(f.full_name);
    pickBox.addEventListener("change", () => { if (pickBox.checked) combinePicks.add(f.full_name); else combinePicks.delete(f.full_name); drawCombineButton(); });
    head.prepend(pickBox);

    const titles = el("ul");
    row.cmp.titles.slice(0, 5).forEach((t) => titles.append(el("li", {}, t)));
    c.append(el("div", { class: "muted" }, `Changes ${row.cmp.files.length}${row.cmp.fileListCut ? "+ (GitHub cut the list short)" : ""} files. Latest commits:`), titles);
    const flags = row.scan.findings.filter((x) => x[0] !== "LOW");
    const doms = Object.keys(row.scan.domains);
    if (flags.length || doms.length) {
      const d = el("details", { class: "scan" }, el("summary", {}, `Scan: ${row.scan.counts.HIGH} serious, ${row.scan.counts.MEDIUM} to check, ${row.scan.counts.LOW} minor`));
      const ul = el("ul");
      flags.slice(0, 25).forEach(([sev, label, file, line, why]) => ul.append(el("li", {}, `${sev}: ${label} in ${file}${line ? ":" + line : ""}. ${why}`.slice(0, 260))));
      doms.slice(0, 8).forEach((dom) => ul.append(el("li", {}, `New web address: ${dom} (${row.scan.domains[dom].slice(0, 3).join(", ")})`)));
      d.append(ul);
      c.append(d);
    }
    const ai = aiBox(row);
    if (ai) c.append(ai);

    const actions = el("div", { class: "actions" });
    const aiBtn = btn(row.aiBusy ? "Reviewing..." : row.ai ? "Run AI review again" : "AI review...", "secondary");
    aiBtn.disabled = !!row.aiBusy;
    aiBtn.title = cc().aiOn ? "Shows exactly what would be sent to Anthropic, and sends it only if you say so"
      : !cc().aiKey ? "Add an AI key in Settings to turn this on" : `AI review is off for ${current.site} in Settings`;
    aiBtn.addEventListener("click", () => (cc().aiOn ? runAi(row) : chrome.runtime.openOptionsPage()));
    const blocked = row.scan.verdict === "DO NOT FORK";
    const forkBtn = btn(row.forkedUrl ? "Forked" : row.forkBusy ? "Forking..." : "Fork a copy...", "");
    forkBtn.disabled = blocked || !!row.forkedUrl || !!row.forkBusy;
    forkBtn.title = blocked ? "Blocked: the scan found serious flags" : cc().canFork ? `Create a fork in your account on ${current.site} (asks first)` : "Add a fork token in Settings to turn this on";
    forkBtn.addEventListener("click", () => (cc().canFork ? startFork(row) : chrome.runtime.openOptionsPage()));
    const deepBtn = btn("Deep scan", "secondary");
    deepBtn.title = "Look at this whole fork, not just what it changed: install scripts, workflows, dependencies and more";
    deepBtn.addEventListener("click", () => { location.href = "deep.html?" + new URLSearchParams({ site: current.site, repo: f.full_name }); });
    actions.append(aiBtn, deepBtn, forkBtn);
    if (row.forkedUrl) actions.append(el("span", { class: "good" }, "Created: "), link(row.forkedUrl, row.forkedName));
    if (row.forkError) actions.append(el("span", { class: "err" }, row.forkError));
    c.append(actions);
    return c;
  }

  function redraw(row) {
    const old = cards.get(row);
    const fresh = card(row);
    cards.set(row, fresh);
    if (old && old.isConnected) old.replaceWith(fresh);
  }

  function showRows() {
    if (!current) return;
    const rows = Core.visibleRows(current.rows, showUntouched);
    const live = new Set(rows);
    for (const k of [...cards.keys()]) if (!live.has(k)) cards.delete(k);
    for (const r of rows) if (!cards.has(r)) cards.set(r, card(r));
    $("list").replaceChildren(...rows.map((r) => cards.get(r)));
    const c = current.counts;
    $("untouchedText").textContent = `Show untouched copies (${c ? c.untouched + c.neverPushed : 0})`;
    $("untouched").checked = showUntouched;
    if (c) {
      let text = Core.summary({ ...c, showUntouched });
      if (!current.done) text = `Still checking. ${text}`;
      if (current.done && c.oldest > 60000) text += ` Remembered from about ${Math.round(c.oldest / 60000)} minutes ago; Refresh asks GitHub again.`;
      if (current.message) text += ` ${current.message}`;
      $("status").textContent = text;
    }
  }

  // ------------------------------------------------------------ dialogs

  /** A small modal. `build(ok)` returns the body nodes and may enable or disable the OK button. Resolves with the OK value or null. */
  function dialog(title, okText, build) {
    return new Promise((resolve) => {
      const ok = el("button", { type: "button" }, okText);
      const cancel = btn("Cancel", "secondary");
      const box = el("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": title }, el("h2", {}, title));
      const getValue = build(box, ok) || (() => true);
      const overlay = el("div", { class: "overlay" }, box);
      const close = (v) => { overlay.remove(); document.removeEventListener("keydown", onKey); resolve(v); };
      const onKey = (e) => { if (e.key === "Escape") close(null); };
      ok.addEventListener("click", () => close(getValue()));
      cancel.addEventListener("click", () => close(null));
      box.append(el("div", { class: "buttons" }, cancel, ok));
      document.addEventListener("keydown", onKey);
      document.body.append(overlay);
      cancel.focus();
    });
  }

  /** Shows exactly what the AI review would send, before anything is sent. */
  function previewAi(p) {
    return dialog("Send this to Anthropic for an AI review?", "Send to Anthropic", (box) => {
      box.append(
        el("p", {}, `This is everything fork-scout will send, apart from your API key. Nothing has been sent yet.`),
        el("div", { class: "request" }, `POST ${p.endpoint}`),
        el("ul", {}, el("li", {}, `Model: ${p.model}`), el("li", {}, `Size: ${p.chars.toLocaleString()} characters (about ${Math.ceil(p.chars / 4).toLocaleString()} tokens), billed to your key`),
          el("li", {}, `Code from: ${p.site}`), p.truncated ? el("li", {}, "Some changes were too large to include, so the AI cannot answer \"clear\".") : null),
        el("details", {}, el("summary", {}, "Instructions to the AI"), el("pre", {}, p.system)),
        el("details", { open: "" }, el("summary", {}, "The fork's changes, as sent"), el("pre", {}, p.text)));
    });
  }

  async function runAi(row) {
    row.aiError = null;
    const p = await send({ type: "ai-preview", site: current.site, fork: row.fork.full_name, upstream: `${current.owner}/${current.repo}`,
      cmp: row.cmp, scan: row.scan, fingerprint: row.fingerprint });
    if (!p.ok) { row.aiError = p.error; return redraw(row); }
    if (!(await previewAi(p))) return;
    row.aiBusy = true; redraw(row);
    const res = await send({ type: "ai-review", site: current.site, fork: row.fork.full_name, previewId: p.previewId });
    row.aiBusy = false;
    if (res.ok) row.ai = res.review; else row.aiError = res.error;
    redraw(row);
  }

  /** The confirmation before the one write: names the site, the account, the exact request and what it creates. */
  function confirmFork(row, login) {
    const preview = Scan.gate({ scan: row.scan, ai: row.ai || null, shownFingerprint: row.fingerprint, nowFingerprint: row.fingerprint, accept: false });
    const needsAccept = !!preview.needsAccept;
    const onGithub = current.site === Hosts.GITHUB_ID;
    const lic = Core.licenceNote(row.fork.licence, upLicence());
    return dialog(`Create a fork on ${current.site}?`, "Create fork", (box, ok) => {
      const accept = el("input", { type: "checkbox" });
      ok.disabled = needsAccept || (!preview.ok && !needsAccept);
      accept.addEventListener("change", () => (ok.disabled = !accept.checked));
      box.append(
        el("p", {}, `This copies ${row.fork.full_name} into your account on ${current.site}. Nothing is installed or run. Exactly one request is sent:`),
        el("div", { class: "request" }, `POST ${cc().api}/repos/${row.fork.full_name}/forks`, el("br"), `{"default_branch_only": true}`),
        el("ul", {},
          el("li", {}, `Account: ${login} on ${current.site}`),
          el("li", {}, `Creates: ${login}/${row.fork.name}, with only the default branch (${row.fork.default_branch})`),
          el("li", {}, onGithub ? "Visibility: public (on github.com, a fork of a public repository is always public)."
            : "Visibility: the same as the original on this site (a private or internal repository stays that way)."),
          el("li", {}, lic.differs ? `Licence: ${lic.text}. Check what that allows before using this code.` : `Licence: ${row.fork.licence === "none" ? "none detected, so by default nobody may reuse the code" : row.fork.licence}.`),
          el("li", {}, `Pattern scan: ${row.scan.verdict === "NO RED FLAGS" ? "no red flags found" : row.scan.verdict.toLowerCase()} (${row.scan.counts.HIGH} serious, ${row.scan.counts.MEDIUM} to check).`),
          el("li", {}, row.ai ? `AI review (${row.ai.model}): ${row.ai.verdict}.` : "No AI review was run for this fork.")));
      if (needsAccept) box.append(el("label", {}, accept, " I have read the flagged items above and accept them."));
      if (!preview.ok && !needsAccept) box.append(el("p", { class: "err" }, preview.reason));
      return () => ({ accept: accept.checked });
    });
  }

  async function startFork(row) {
    row.forkError = null;
    const who = await send({ type: "whoami", site: current.site });
    if (!who.ok) { row.forkError = who.error; return redraw(row); }
    const choice = await confirmFork(row, who.login);
    if (!choice) return;
    row.forkBusy = true; redraw(row);
    const res = await send({
      type: "fork-create", site: current.site, fork: row.fork.full_name, shownFingerprint: row.fingerprint, accept: choice.accept,
      ai: row.ai ? { verdict: row.ai.verdict, fingerprint: row.ai.fingerprint } : null,
    });
    row.forkBusy = false;
    if (res.ok) { row.forkedUrl = res.url; row.forkedName = res.name; } else row.forkError = res.error;
    redraw(row);
  }

  // ------------------------------------------------------------ loading a repo

  async function load(site, text, { refresh = false } = {}) {
    await refreshCaps(site);
    const parsed = Hosts.parseRepoInput(text, siteRecords(), site);
    if (parsed.error) return void ($("status").textContent = parsed.error);
    if (parsed.site.id !== caps.site) await refreshCaps(parsed.site.id);
    const mine = ++seq;
    current = { site: parsed.site.id, web: parsed.site.web, owner: parsed.owner, repo: parsed.repo, rows: [], counts: null, done: false, caps };
    const cur = current;
    $("site").value = cur.site;
    $("repo").value = `${cur.owner}/${cur.repo}`;
    history.replaceState(null, "", `?${new URLSearchParams({ site: cur.site, repo: `${cur.owner}/${cur.repo}` })}`);
    document.title = `fork-scout: ${cur.owner}/${cur.repo}`;
    $("repoTitle").textContent = `Forks of ${cur.owner}/${cur.repo}${cur.site === Hosts.GITHUB_ID ? "" : ` on ${cur.site}`}`;
    $("repoBar").hidden = false;
    $("repoMsg").textContent = "";
    $("list").replaceChildren();
    cards = new Map();
    combinePicks = new Set();
    drawCombineButton();
    $("status").textContent = "Loading forks...";
    drawWatchButton();
    try {
      await Core.loadForks({
        site: cur.site, owner: cur.owner, repo: cur.repo, R, refresh, limit: caps.hasToken ? Core.LIMIT_WITH_TOKEN : Core.LIMIT_NO_TOKEN,
        onRows: (rows, counts) => { cur.rows = rows; cur.counts = counts; if (mine === seq) showRows(); },
        onStatus: (t, isError) => {
          if (isError) cur.message = t;
          if (mine !== seq) return;
          if (cur.counts) showRows(); else $("status").textContent = t;
        },
      });
    } catch (e) {
      if (mine === seq) $("status").textContent = "Something went wrong reading GitHub.";
    }
    cur.done = true;
    if (mine !== seq) return;
    showRows();
    refreshCaps(cur.site);
    if (cur.counts) {
      const { savedScans } = await chrome.storage.local.get("savedScans");
      if (Array.isArray(savedScans) && savedScans.some((s) => s.site === cur.site && s.repo === `${cur.owner}/${cur.repo}`)) {
        await chrome.storage.local.set({ savedScans: Exp.noteRun(savedScans, cur.site, `${cur.owner}/${cur.repo}`, cur.counts) });
        drawSaved();
      }
    }
  }

  // ------------------------------------------------------------ export

  function download(name, text, type) {
    const href = URL.createObjectURL(new Blob([text], { type }));
    const a = el("a", { href, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 2000);
  }
  const exportMeta = () => ({ site: current.site, repo: `${current.owner}/${current.repo}`, web: current.web, upstreamLicence: upLicence(),
    summary: current.counts ? Core.summary({ ...current.counts, showUntouched: true }) : "", at: Date.now() });

  $("csv").addEventListener("click", () => {
    if (!current || !current.rows.length) return void ($("repoMsg").textContent = "Nothing to export yet.");
    // The leading byte-order mark makes Excel read the file as UTF-8.
    download(Exp.fileName([current.site === Hosts.GITHUB_ID ? "" : current.site, current.owner, current.repo], "csv"), "﻿" + Exp.toCsv(Exp.forkTable(current.rows, exportMeta())), "text/csv;charset=utf-8");
  });
  $("md").addEventListener("click", () => {
    if (!current || !current.rows.length) return void ($("repoMsg").textContent = "Nothing to export yet.");
    download(Exp.fileName([current.site === Hosts.GITHUB_ID ? "" : current.site, current.owner, current.repo], "md"), Exp.forkMarkdown(current.rows, exportMeta()), "text/markdown;charset=utf-8");
  });

  // ------------------------------------------------------------ saved scans

  async function drawSaved() {
    const { savedScans } = await chrome.storage.local.get("savedScans");
    const list = Array.isArray(savedScans) ? savedScans : [];
    $("savedCount").textContent = list.length ? `(${list.length})` : "";
    if (!list.length) return void $("savedList").replaceChildren(el("p", { class: "muted" }, "None yet. Load a repository and press \"Save this scan\" to rerun it later with one click."));
    $("savedList").replaceChildren(...list.map((s) => {
      const run = btn("Run");
      run.addEventListener("click", () => { showUntouched = !!s.showUntouched; load(s.site, s.repo); });
      const del = btn("Delete");
      del.addEventListener("click", async () => {
        const fresh = ((await chrome.storage.local.get("savedScans")).savedScans || []).filter((x) => x.name !== s.name);
        await chrome.storage.local.set({ savedScans: fresh });
        drawSaved();
      });
      const last = s.lastRun ? `last run ${Core.dateAndAge(new Date(s.lastRun.at).toISOString())}: ${s.lastRun.unique} with changes of ${s.lastRun.checked} checked` : "not run since saved";
      return el("div", { class: "item" }, el("strong", {}, s.name), el("span", { class: "muted" }, `${s.repo}${s.site === Hosts.GITHUB_ID ? "" : ` on ${s.site}`} · ${last}`), el("span", { class: "grow" }), run, del);
    }));
  }

  $("saveScan").addEventListener("click", () => {
    if (!current) return;
    $("saveForm").hidden = false;
    $("scanName").value = `${current.owner}/${current.repo}`;
    $("scanName").select();
  });
  $("saveCancel").addEventListener("click", () => ($("saveForm").hidden = true));
  $("saveGo").addEventListener("click", async () => {
    const { savedScans } = await chrome.storage.local.get("savedScans");
    const lastRun = current.counts ? { at: Date.now(), unique: current.counts.unique, checked: current.counts.checked, untouched: current.counts.untouched + current.counts.neverPushed } : null;
    const out = Exp.saveScan(savedScans, { name: $("scanName").value, site: current.site, repo: `${current.owner}/${current.repo}`, showUntouched, lastRun });
    if (!out.ok) return void ($("repoMsg").textContent = out.error);
    await chrome.storage.local.set({ savedScans: out.list });
    $("saveForm").hidden = true;
    $("repoMsg").textContent = `Saved as "${out.list[0].name}".`;
    $("saved").open = true;
    drawSaved();
  });

  // ------------------------------------------------------------ release alerts

  let watches = [];
  async function drawAlerts() {
    const res = await send({ type: "watch-list" });
    watches = res.ok ? res.watches : [];
    $("notify").checked = res.ok ? res.notify : true;
    const unseen = watches.filter((w) => w.unseen).length;
    $("alertCount").textContent = watches.length ? `(${watches.length} watched${unseen ? `, ${unseen} new` : ""})` : "";
    if (unseen) $("alerts").open = true;
    drawWatchButton();
    if (!watches.length) return void $("alertList").replaceChildren(el("p", { class: "muted" }, "Not watching anything yet. Load a repository and press \"Watch for new releases\"."));
    $("alertList").replaceChildren(...watches.map((w) => {
      const site = caps.sites.find((s) => s.id === w.site) || { web: `https://${w.site}` };
      const release = w.lastTag ? link(w.lastUrl || Hosts.repoUrl(site, w.upstream), `${w.lastName || w.lastTag}${w.lastPublished ? `, ${Core.dateAndAge(w.lastPublished)}` : ""}`)
        : el("span", { class: "muted" }, w.lastCheck ? "no releases yet" : "not checked yet");
      const seen = btn("Mark seen");
      seen.hidden = !w.unseen;
      seen.addEventListener("click", async () => { await send({ type: "watch-seen", site: w.site, repo: w.repo }); drawAlerts(); });
      const stop = btn("Stop watching");
      stop.addEventListener("click", async () => { await send({ type: "watch-remove", site: w.site, repo: w.repo }); drawAlerts(); });
      const keep = btn("Keep up to date");
      keep.hidden = w.repo === w.upstream; // only a fork has an original to follow
      keep.addEventListener("click", () => { location.href = `sync.html?${new URLSearchParams({ site: w.site, repo: w.repo })}`; });
      return el("div", { class: "item" },
        w.unseen ? el("span", { class: "badge check" }, "New release") : null,
        el("strong", {}, w.repo === w.upstream ? w.repo : `${w.upstream}`),
        el("span", { class: "muted" }, w.repo === w.upstream ? "" : `(original of your ${w.repo})`),
        el("span", {}, "Latest: ", release),
        w.lastError ? el("span", { class: "err" }, w.lastError) : null,
        el("span", { class: "grow" }), keep, seen, stop);
    }));
  }

  function drawWatchButton() {
    const b = $("watch");
    if (!current) return;
    const w = watches.find((x) => x.site === current.site && x.repo.toLowerCase() === `${current.owner}/${current.repo}`.toLowerCase());
    b.textContent = w ? "Watching releases (stop)" : "Watch for new releases";
    b.dataset.watching = w ? "yes" : "";
  }

  $("watch").addEventListener("click", async () => {
    if (!current) return;
    const repo = `${current.owner}/${current.repo}`;
    const w = watches.find((x) => x.site === current.site && x.repo.toLowerCase() === repo.toLowerCase());
    if (w) {
      await send({ type: "watch-remove", site: current.site, repo: w.repo });
      $("repoMsg").textContent = "Stopped watching.";
      return drawAlerts();
    }
    $("repoMsg").textContent = "Checking its releases...";
    const res = await send({ type: "watch-add", site: current.site, repo });
    $("repoMsg").textContent = res.ok ? `Watching for new releases of ${res.upstream}${res.upstream.toLowerCase() === repo.toLowerCase() ? "" : ", the project this fork came from"}.` : res.error;
    drawAlerts();
  });
  $("checkNow").addEventListener("click", async () => {
    $("checkNow").disabled = true;
    const res = await send({ type: "watch-check" });
    $("checkNow").disabled = false;
    await drawAlerts();
    if (res.ok) $("alertCount").textContent += ` · just checked: ${res.news ? `${res.news} new` : "nothing new"}`;
  });
  $("seenAll").addEventListener("click", async () => { await send({ type: "watch-seen", all: true }); drawAlerts(); });
  $("notify").addEventListener("change", () => send({ type: "watch-notify", on: $("notify").checked }));

  // ------------------------------------------------------------ wiring

  $("untouched").addEventListener("change", () => { showUntouched = $("untouched").checked; showRows(); });
  $("refresh").addEventListener("click", () => current && load(current.site, `${current.owner}/${current.repo}`, { refresh: true }));
  $("form").addEventListener("submit", (e) => { e.preventDefault(); load(siteId(), $("repo").value); });
  $("site").addEventListener("change", () => refreshCaps($("site").value));
  $("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("combineBtn").addEventListener("click", () => {
    if (!current || !combinePicks.size) return;
    location.href = "combine.html?" + new URLSearchParams({ site: current.site, repo: `${current.owner}/${current.repo}`, forks: [...combinePicks].join(",") });
  });
  $("deepBtn").addEventListener("click", () => { const q = new URLSearchParams({ site: current ? current.site : siteId() }); if (current) q.set("repo", current.owner + "/" + current.repo); location.href = "deep.html?" + q; });
  $("syncBtn").addEventListener("click", () => { location.href = `sync.html?${new URLSearchParams({ site: current ? current.site : siteId() })}`; });
  $("searchBtn").addEventListener("click", () => {
    const q = new URLSearchParams({ site: current ? current.site : siteId() });
    if (current) q.set("forksOf", `${current.owner}/${current.repo}`);
    location.href = `search.html?${q}`;
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { refreshCaps(current ? current.site : siteId()); drawAlerts(); } });

  const params = new URLSearchParams(location.search);
  await refreshCaps(params.get("site") || Hosts.GITHUB_ID);
  drawSaved();
  drawAlerts();
  if (params.get("repo")) load(params.get("site") || Hosts.GITHUB_ID, params.get("repo"));
})();
