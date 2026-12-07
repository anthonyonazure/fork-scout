/* The deep scan page: reads a repository's file list and a budgeted set of its files through the background worker,
 * analyses them with deepscan.js, optionally asks OSV and OpenSSF Scorecard, and shows the findings by section.
 * Everything from GitHub or the outside services is inserted as plain text, never as HTML. */
(async function () {
  const Scan = self.ForkScoutScan;
  const Hosts = self.ForkScoutHosts;
  const Core = self.ForkScoutCore;
  const Exp = self.ForkScoutExport;
  const Sync = self.ForkScoutSync;
  const Deep = self.ForkScoutDeep;
  const $ = (id) => document.getElementById(id);
  const send = (msg) => chrome.runtime.sendMessage(msg).then((r) => r || { ok: false, error: "No answer from fork-scout." },
    () => ({ ok: false, error: "fork-scout is not responding. Reload this page." }));
  const R = Scan.prepare(await (await fetch("rules.json")).json());
  const popular = await (await fetch("popular.json")).json();
  let sites = [{ id: Hosts.GITHUB_ID, web: Hosts.GITHUB.web }];
  let caps = {};
  let last = null; // the last report, for export
  let seq = 0;

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) (k === "class" ? (n.className = v) : n.setAttribute(k, v));
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const link = (href, text) => { const a = el("a", { href: href || "#" }); a.textContent = text; return a; };
  const siteId = () => $("site").value || Hosts.GITHUB_ID;
  const site = () => sites.find((s) => s.id === siteId()) || sites[0];
  const say = (text, isError = false) => { $("status").className = isError ? "err" : "muted"; $("status").textContent = text; };
  const ask = (path) => send({ type: "github-get", site: siteId(), path });

  async function refreshCaps() {
    const c = await send({ type: "capabilities", site: siteId() });
    if (c.ok) caps = c;
    const enterprise = siteId() !== Hosts.GITHUB_ID;
    $("outside").disabled = enterprise;
    if (enterprise) $("outside").checked = false;
    $("outsideText").title = enterprise ? "Outside lookups are off for Enterprise sites" : "";
  }

  async function scan(repo) {
    const mine = ++seq;
    last = null;
    $("report").replaceChildren();
    $("run").disabled = true;
    try {
      await refreshCaps();
      const max = caps.hasToken ? 40 : 12;
      say("Reading the repository...");
      const info = await ask(`/repos/${repo}`);
      if (!info.ok) return say(info.error, true);
      const full = info.data.full_name;
      const branch = info.data.default_branch;
      const isPrivate = !!info.data.private;
      $("privateWrap").hidden = !isPrivate || siteId() !== Hosts.GITHUB_ID;
      const commit = await ask(`/repos/${full}/commits/${encodeURIComponent(branch)}`);
      if (!commit.ok) return say(commit.error, true);
      const treeSha = commit.data.commit && commit.data.commit.tree && commit.data.commit.tree.sha;
      if (!/^[0-9a-f]{40}$/.test(treeSha || "")) return say("GitHub did not give the repository's file list.", true);
      const tree = await ask(`/repos/${full}/git/trees/${treeSha}?recursive=1`);
      if (!tree.ok) return say(tree.error, true);
      const p = Deep.plan(tree.data, R, { max });
      const findings = [...p.findings];
      const deps = [];
      const declared = [];
      let read = 0;
      say(`Reading ${p.read.length} of the most telling files...`);
      const queue = [...p.read];
      const worker = async () => {
        while (queue.length) {
          const file = queue.shift();
          const blob = await ask(`/repos/${full}/git/blobs/${file.sha}`);
          if (mine !== seq) return;
          read++;
          say(`Read ${read} of ${p.read.length} files...`);
          if (!blob.ok || !blob.data || blob.data.encoding !== "base64") continue;
          let text;
          try { text = Sync.fromBase64(blob.data.content); } catch (e) { continue; }
          if (file.kind === "workflow" || file.kind === "action") {
            findings.push(...Deep.workflowFindings(file.path, text), ...Deep.ruleFindings(R, file.path, text, "workflows").findings);
          } else if (file.kind === "install") {
            findings.push(...Deep.installFindings(file.path, text), ...Deep.ruleFindings(R, file.path, text, "install").findings);
            declared.push(...Deep.declaredNames(file.path, text));
          } else if (file.kind === "lockfile") {
            deps.push(...Deep.dependencies(file.path, text));
            declared.push(...Deep.declaredNames(file.path, text));
          } else if (file.kind === "script") {
            findings.push(...Deep.ruleFindings(R, file.path, text, "code").findings);
          } else if (file.kind === "secretfile") {
            findings.push(...Deep.secretFileFindings(file.path, text));
          } else if (file.kind === "large") {
            // Whole application files: only serious rule hits. The medium rules (sending data, running programs) are
            // ordinary in application code; they matter in a fork's changes and in install scripts.
            findings.push(...Deep.disguisedFindings(file.path, text), ...Deep.ruleFindings(R, file.path, text, "code").findings.filter((x) => x.sev === "HIGH"));
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (mine !== seq) return;
      // Only the dependencies the project chose itself: indirect ones in lock files are many and mostly legitimate.
      findings.push(...Deep.lookalikes(declared, popular));

      const outsideNotes = [];
      let card = null;
      if ($("outside").checked && siteId() === Hosts.GITHUB_ID) {
        const allowPrivate = $("allowPrivate").checked;
        if (deps.length) {
          say(`Asking OSV about ${deps.length} dependencies...`);
          const batch = await send({ type: "outside", site: siteId(), repo: full, kind: "osv-batch", queries: Deep.osvQueries(deps), allowPrivate });
          if (batch.ok) {
            const hits = Deep.osvHits(deps.slice(0, 1000), batch.data);
            outsideNotes.push(`OSV: ${hits.length} known vulnerabilit${hits.length === 1 ? "y" : "ies"} in ${Math.min(deps.length, 1000)} dependencies checked (sent: package names and versions).`);
            // Details (summary and severity) for every listed vulnerability, four at a time.
            const listed = hits.slice(0, 40);
            let next = 0;
            const getDetails = async () => {
              while (next < listed.length) {
                const hit = listed[next++];
                const detail = await send({ type: "outside", site: siteId(), repo: full, kind: "osv-vuln", id: hit.id, allowPrivate });
                findings.push(Deep.vulnFinding(hit, detail && detail.ok ? detail.data : null));
              }
            };
            await Promise.all([getDetails(), getDetails(), getDetails(), getDetails()]);
            if (hits.length > 40) outsideNotes.push(`Only the first 40 vulnerabilities are listed; ${hits.length - 40} more were found.`);
          } else outsideNotes.push(`OSV: ${batch.error}`);
        } else outsideNotes.push("OSV: no lock file with exact versions was found, so dependencies could not be checked for known vulnerabilities.");
        if (!isPrivate) {
          say("Asking OpenSSF Scorecard...");
          const sc = await send({ type: "outside", site: siteId(), repo: full, kind: "scorecard" });
          if (sc.ok) { card = Deep.scorecard(sc.data); if (card) findings.push(...card.findings); outsideNotes.push(`OpenSSF Scorecard: ${card ? `${card.score}/10 (rated ${card.date})` : "no usable answer"} (sent: the repository's name).`); }
          else outsideNotes.push(`OpenSSF Scorecard: ${sc.error}`);
        }
      } else outsideNotes.push(siteId() === Hosts.GITHUB_ID ? "Outside services were not asked (switched off for this scan)." : "Outside services are never asked for Enterprise sites.");

      last = { repo: full, site: siteId(), web: site().web, branch, at: Date.now(), plan: p, findings: Deep.sorted(findings), deps: deps.length, outsideNotes, card };
      say("");
      render();
    } finally {
      if (mine === seq) $("run").disabled = false;
    }
  }

  function render() {
    const r = last;
    const sum = Deep.summarize(r.findings);
    const cls = sum.counts.HIGH ? "bad" : sum.counts.MEDIUM ? "check" : "ok";
    const top = el("div", { class: "card" },
      el("h2", { style: "margin-top:0" }, `${r.repo} `, el("span", { class: `badge ${cls}` }, sum.verdict)),
      el("div", {}, `${sum.counts.HIGH} serious, ${sum.counts.MEDIUM} to check, ${sum.counts.LOW} minor.`),
      el("div", { class: "muted" }, `Looked at the list of all ${r.plan.files.toLocaleString()} files${r.plan.truncated ? " (GitHub cut the list short, so some were not listed)" : ""} and read ${r.plan.read.length} of the most telling ones${r.plan.notRead ? `; ${r.plan.notRead} more were not read, to save requests` : ""}. ${r.deps} exact dependency versions found in lock files. Branch: ${r.branch}.`),
      r.plan.tooBig.length ? el("div", { class: "err" }, `Too big to read in the browser, so not checked: ${r.plan.tooBig.slice(0, 5).join(", ")}${r.plan.tooBig.length > 5 ? ` and ${r.plan.tooBig.length - 5} more` : ""}.`) : null,
      el("ul", { class: "muted" }, ...r.outsideNotes.map((n) => el("li", {}, n))),
      el("div", { class: "muted" }, "Not covered by this browser scan: secrets in older history, the contents of every file, and what binaries actually contain. Those need a copy of the whole repository (planned as a separate step)."));
    const exp = el("div", { class: "line" });
    const md = el("button", { type: "button", class: "secondary small" }, "Download report (Markdown)");
    md.addEventListener("click", () => download(Exp.fileName(["deep", r.repo.replace("/", "-")], "md"), markdown(r, sum), "text/markdown;charset=utf-8"));
    const csv = el("button", { type: "button", class: "secondary small" }, "Download spreadsheet (CSV)");
    csv.addEventListener("click", () => download(Exp.fileName(["deep", r.repo.replace("/", "-")], "csv"), "﻿" + Exp.toCsv(table(r)), "text/csv;charset=utf-8"));
    exp.append(md, csv);
    top.append(exp);
    const out = [top];
    if (r.card) {
      const d = el("details", { class: "card" }, el("summary", {}, `OpenSSF Scorecard: ${r.card.score}/10 (rated ${r.card.date})`));
      d.append(el("ul", {}, ...r.card.checks.map((c) => el("li", {}, `${c.name}: ${c.score < 0 ? "not applicable" : `${c.score}/10`}. ${c.reason}`))));
      out.push(d);
    }
    for (const [key, title] of Object.entries(Deep.SECTIONS)) {
      const items = r.findings.filter((x) => x.section === key);
      const box = el("div", { class: "card" }, el("h3", { style: "margin-top:0" }, `${title} `, el("span", { class: "muted" }, items.length ? `(${items.length})` : "(nothing found)")));
      for (const x of items.slice(0, 60)) {
        const where = x.file ? link(`${r.web}/${r.repo}/blob/${encodeURIComponent(r.branch)}/${x.file.split("/").map(encodeURIComponent).join("/")}${x.line ? `#L${x.line}` : ""}`, `${x.file}${x.line ? `:${x.line}` : ""}`) : null;
        box.append(el("div", { class: "finding" }, el("span", { class: `badge ${x.sev}` }, x.sev === "HIGH" ? "serious" : x.sev === "MEDIUM" ? "check" : "minor"),
          el("div", { class: "what" }, el("strong", {}, x.label), where ? " in " : "", where, el("div", { class: "muted" }, x.why), x.link ? link(x.link, "details") : null)));
      }
      if (items.length > 60) box.append(el("div", { class: "muted" }, `${items.length - 60} more not shown; see the downloaded report.`));
      out.push(box);
    }
    $("report").replaceChildren(...out);
  }

  const table = (r) => ({
    columns: ["Severity", "Section", "What", "File", "Line", "Why", "Link"],
    rows: r.findings.map((x) => [x.sev, Deep.SECTIONS[x.section], x.label, x.file, x.line || "", x.why, x.link]),
  });
  function markdown(r, sum) {
    const lines = [`# Deep scan of ${Exp.mdCell(r.repo)}`, "", `Made by fork-scout on ${new Date(r.at).toISOString().slice(0, 16).replace("T", " ")} UTC, branch ${Exp.mdCell(r.branch)}. Result: ${sum.verdict} (${sum.counts.HIGH} serious, ${sum.counts.MEDIUM} to check, ${sum.counts.LOW} minor).`, ""];
    for (const n of r.outsideNotes) lines.push(`- ${Exp.mdCell(n)}`);
    lines.push("", Exp.mdTable(table(r)), "", "A clean result means no red flags were found, never that the code is safe.", "");
    return lines.join("\n");
  }
  function download(name, text, type) {
    const href = URL.createObjectURL(new Blob([text], { type }));
    const a = el("a", { href, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 2000);
  }

  $("form").addEventListener("submit", (e) => {
    e.preventDefault();
    const parsed = Hosts.parseRepoInput($("repo").value, sites, siteId());
    if (parsed.error) return say(parsed.error, true);
    $("site").value = parsed.site.id;
    $("repo").value = `${parsed.owner}/${parsed.repo}`;
    history.replaceState(null, "", `?${new URLSearchParams({ site: parsed.site.id, repo: `${parsed.owner}/${parsed.repo}` })}`);
    scan(`${parsed.owner}/${parsed.repo}`);
  });
  $("site").addEventListener("change", refreshCaps);
  $("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("resultsBtn").addEventListener("click", () => { location.href = `results.html?${new URLSearchParams({ site: siteId() })}`; });

  const params = new URLSearchParams(location.search);
  const c = await send({ type: "capabilities", site: params.get("site") || Hosts.GITHUB_ID });
  if (c.ok) { caps = c; sites = c.sites; }
  $("site").replaceChildren(...sites.map((s) => el("option", { value: s.id }, s.id)));
  $("site").value = c.ok ? c.site : Hosts.GITHUB_ID;
  $("site").hidden = sites.length < 2;
  await refreshCaps();
  if (params.get("repo")) { $("repo").value = params.get("repo"); $("form").requestSubmit(); }
})();
