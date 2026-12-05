/* Exports and saved scans. Pure functions only (no page, no storage), shared by the results and search pages and the tests.
 * Fork names, descriptions and commit titles are written by strangers, so:
 * - In CSV, a cell that starts like a formula (=, +, -, @) is prefixed with ' so a spreadsheet shows it instead of running it.
 * - In Markdown, table cells are escaped and HTML is neutralised, so a fork cannot inject links, images or markup. */
(function (root) {
  const FORMULA = /^[=+\-@\t\r]/;

  function csvCell(v) {
    let s = v == null ? "" : String(v);
    if (FORMULA.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  const toCsv = (table) => [table.columns, ...table.rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

  function mdCell(v) {
    return String(v == null ? "" : v).replace(/[\r\n]+/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|")
      .replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/([`*_[\]!])/g, "\\$1").trim();
  }
  const mdTable = (table) => [
    `| ${table.columns.map(mdCell).join(" | ")} |`,
    `| ${table.columns.map(() => "---").join(" | ")} |`,
    ...table.rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`),
  ].join("\n");

  const day = (iso) => (iso ? String(iso).slice(0, 10) : "");
  const verdictWords = { "DO NOT FORK": "serious flags", "REVIEW BEFORE FORKING": "check before copying", "NO RED FLAGS": "no red flags found" };

  /** The fork list as a table. `meta` is { web, upstreamLicence }. */
  function forkTable(rows, meta) {
    const columns = ["Fork", "Address", "Commits of its own", "Ahead", "Behind", "Last commit", "Stars", "Licence", "Licence differs from original",
      "Scan result", "Serious", "To check", "Minor", "AI review", "Latest commit titles"];
    return {
      columns,
      rows: rows.map((r) => [
        r.fork.full_name, `${meta.web}/${r.fork.full_name}`, r.unique ? "yes" : "no", r.ahead, r.behind == null ? "" : r.behind,
        day(r.lastCommit), r.fork.stargazers_count, r.fork.licence || "none",
        meta.upstreamLicence && (r.fork.licence || "none") !== meta.upstreamLicence ? "yes" : "no",
        r.scan ? verdictWords[r.scan.verdict] || r.scan.verdict : "not scanned (no changes)",
        r.scan ? r.scan.counts.HIGH : "", r.scan ? r.scan.counts.MEDIUM : "", r.scan ? r.scan.counts.LOW : "",
        r.ai ? r.ai.verdict : "", r.cmp ? r.cmp.titles.slice(0, 3).join(" / ") : "",
      ]),
    };
  }

  /** A readable report: summary, table, then each fork's flagged items. `meta` is { site, repo, web, upstreamLicence, summary, at }. */
  function forkMarkdown(rows, meta) {
    const out = [`# Forks of ${mdCell(meta.repo)} on ${mdCell(meta.site)}`, "",
      `Made by fork-scout on ${new Date(meta.at).toISOString().slice(0, 16).replace("T", " ")} UTC. Original licence: ${mdCell(meta.upstreamLicence || "unknown")}.`, ""];
    if (meta.summary) out.push(mdCell(meta.summary), "");
    out.push(mdTable(forkTable(rows, meta)), "");
    const flagged = rows.filter((r) => r.scan && r.scan.findings.some((f) => f[0] !== "LOW"));
    if (flagged.length) {
      out.push("## Flagged items", "");
      for (const r of flagged) {
        out.push(`### ${mdCell(r.fork.full_name)}`, "");
        for (const [sev, label, file, line, why] of r.scan.findings.filter((f) => f[0] !== "LOW").slice(0, 25)) {
          out.push(`- ${mdCell(sev)}: ${mdCell(label)} in ${mdCell(file)}${line ? `:${line}` : ""}. ${mdCell(String(why).slice(0, 200))}`);
        }
        out.push("");
      }
    }
    out.push("A clean result means no red flags were found, never that a fork is safe.", "");
    return out.join("\n");
  }

  /** Search results as a table. Each item is a GitHub repository object plus an optional `why` string. */
  function searchTable(items, web) {
    return {
      columns: ["Repository", "Address", "Fork", "Stars", "Language", "Licence", "Last updated", "Topics", "Description"],
      rows: items.map((r) => [r.full_name, `${web}/${r.full_name}`, r.fork ? "yes" : "no", r.stargazers_count || 0, r.language || "",
        !r.license ? "none" : !r.license.spdx_id || r.license.spdx_id === "NOASSERTION" ? "unrecognised" : r.license.spdx_id,
        day(r.pushed_at), (r.topics || []).join(" "), r.description || ""]),
    };
  }
  function searchMarkdown(items, meta) {
    return [`# Search results on ${mdCell(meta.site)}`, "", `Query: ${mdCell(meta.query || "(listed forks)")}`, "",
      mdTable(searchTable(items, meta.web)), ""].join("\n");
  }

  /** A safe download name like fork-scout-owner-repo-2026-12-05.csv */
  function fileName(parts, ext, now = Date.now()) {
    const slug = parts.filter(Boolean).join("-").replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").slice(0, 80);
    return `fork-scout-${slug}-${new Date(now).toISOString().slice(0, 10)}.${ext}`;
  }

  /** Saved scans: { name, site, repo, showUntouched, savedAt, lastRun }. Newest first, names unique, at most 50. */
  function saveScan(list, scan, now = Date.now()) {
    const name = String(scan.name || "").trim().slice(0, 80);
    if (!name) return { ok: false, error: "Give the scan a name." };
    const repo = String(scan.repo || "");
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split("/").some((p) => p === "." || p === "..")) return { ok: false, error: "Load a repository first." };
    const entry = { name, site: String(scan.site), repo: scan.repo, showUntouched: !!scan.showUntouched, savedAt: now, lastRun: scan.lastRun || null };
    const rest = (Array.isArray(list) ? list : []).filter((s) => s && s.name !== name);
    return { ok: true, list: [entry, ...rest].slice(0, 50) };
  }

  /** Records the outcome of a rerun on the saved scan with that site and repo, if any. */
  function noteRun(list, site, repo, counts, now = Date.now()) {
    return (Array.isArray(list) ? list : []).map((s) => (s.site === site && s.repo === repo
      ? { ...s, lastRun: { at: now, unique: counts.unique, checked: counts.checked, untouched: counts.untouched + counts.neverPushed } } : s));
  }

  const api = { csvCell, toCsv, mdCell, mdTable, forkTable, forkMarkdown, searchTable, searchMarkdown, fileName, saveScan, noteRun };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutExport = api;
})(typeof self !== "undefined" ? self : this);
