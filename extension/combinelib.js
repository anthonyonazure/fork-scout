/* Combining forks into one: the pure parts. The copying runs in a GitHub Actions workflow in the user's own fork
 * (workflows/fork-scout-combine.yml with workflows/combine.sh inside it). These helpers check licences, build the exact
 * workflow text and start request, and read the result back. Guidance, not legal advice. */
(function (root) {
  const WORKFLOW_FILE = "fork-scout-combine.yml";
  const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`;
  const MARKER = "# fork-scout-combine-workflow version ";
  const VERSION = 1;
  const PLACEHOLDER = "          __COMBINE_SCRIPT__";
  const MAX_PICKS = 20;
  const MAX_COMMITS = 250;

  // Licence families, by the SPDX ids GitHub reports.
  const PERMISSIVE = new Set(["MIT", "MIT-0", "BSD-2-Clause", "BSD-3-Clause", "BSD-3-Clause-Clear", "ISC", "Apache-2.0", "0BSD", "Unlicense", "Zlib",
    "CC0-1.0", "BSL-1.0", "Python-2.0", "PostgreSQL", "BlueOak-1.0.0", "NCSA", "UPL-1.0"]);
  const WEAK = new Set(["MPL-2.0", "LGPL-2.1", "LGPL-3.0", "EPL-1.0", "EPL-2.0", "CDDL-1.0", "OSL-3.0"]);
  const GPL2 = new Set(["GPL-2.0", "GPL-2.0-only"]);
  const STRONG = new Set(["GPL-2.0", "GPL-2.0-only", "GPL-2.0-or-later", "GPL-3.0", "GPL-3.0-only", "GPL-3.0-or-later", "AGPL-3.0", "AGPL-3.0-only", "AGPL-3.0-or-later"]);
  const say = (l) => (l === "none" ? "no licence" : l === "unrecognised" ? "an unrecognised licence" : l);

  /**
   * Can code under the pick's licence be combined into a project under the target's licence?
   * Returns { level: "ok" | "warn" | "block", text }. A block needs the user's explicit acceptance (or, when the original
   * itself has no licence, cannot be accepted at all).
   */
  function licenceCheck(pick, target) {
    const p = String(pick || "none");
    const t = String(target || "none");
    if (t === "none") return { level: "block", final: true, text: "The original project has no licence, so nobody has the right to reuse or combine its code. fork-scout will not combine into it." };
    if (p === "none") return { level: "block", text: "This fork has no licence. By default nobody may reuse its changes, so you would need the author's permission." };
    if (p === "unrecognised" || t === "unrecognised") return { level: "warn", text: `GitHub could not identify ${p === "unrecognised" ? "this fork's" : "the original's"} licence. Read it before combining.` };
    if (p === t) return { level: "ok", text: `Same licence as the original (${p}).` };
    if (PERMISSIVE.has(p)) {
      if (p === "Apache-2.0" && GPL2.has(t)) return { level: "block", text: "Apache 2.0 code cannot be combined into a GPL 2.0 project (the two licences conflict)." };
      return { level: "ok", text: `${p} is a permissive licence and can be combined into a ${t} project; keep its copyright notice.` };
    }
    if (STRONG.has(p)) {
      if (PERMISSIVE.has(t) || WEAK.has(t)) return { level: "block", text: `${p} code would make the combined project ${p.startsWith("AGPL") ? "AGPL" : "GPL"}; the original's ${t} licence would no longer cover all of it.` };
      if (STRONG.has(t)) {
        if (/^(GPL-3|AGPL)/.test(p) && GPL2.has(t)) return { level: "block", text: `${p} code cannot go into a GPL 2.0 only project.` };
        if (GPL2.has(p) && /^(GPL-3|AGPL)/.test(t)) return { level: "warn", text: "GPL 2.0 code can go into a GPL 3.0 project only if it says \"or later\". Check the fork's licence text." };
        if (p.startsWith("AGPL") && !t.startsWith("AGPL")) return { level: "warn", text: "AGPL code can be combined with GPL 3.0, but the AGPL's network-use terms then apply to the combined work." };
        return { level: "ok", text: `${p} can be combined into a ${t} project.` };
      }
    }
    if (WEAK.has(p)) {
      if (p === "MPL-2.0") return { level: "warn", text: "MPL 2.0: the changed files stay under MPL 2.0 and their source must stay available. Usually fine, but check." };
      return { level: "warn", text: `${p} brings its own terms for the copied code (it suits separate libraries best). Check before combining into a ${t} project.` };
    }
    return { level: "warn", text: `fork-scout does not know whether ${say(p)} can go into a ${say(t)} project. Check by hand.` };
  }

  /** The workflow file exactly as it will be added. */
  function buildWorkflow(template, script) {
    const t = String(template);
    if (!t.includes(PLACEHOLDER) || !t.startsWith(`${MARKER}${VERSION}`)) throw new Error("workflow template is not the expected one");
    const s = String(script).replace(/\r\n/g, "\n").replace(/\n+$/, "");
    if (/\t/.test(s)) throw new Error("the script must not contain tab characters (YAML block)");
    const indented = s.split("\n").map((line) => (line ? `          ${line}` : "")).join("\n");
    return t.replace(PLACEHOLDER, () => indented);
  }
  function workflowVersion(text) {
    const first = String(text || "").split("\n", 1)[0];
    if (!first.startsWith(MARKER)) return null;
    const v = Number(first.slice(MARKER.length).trim());
    return Number.isInteger(v) && v > 0 ? v : null;
  }

  const SHA = /^[0-9a-f]{40}$/;
  const NAME = /^[\w.-]+\/[\w.-]+$/;
  /** The picks list the workflow receives. Every value is checked here and again by the workflow. */
  function picksInput(picks) {
    if (!Array.isArray(picks) || picks.length < 1 || picks.length > MAX_PICKS) throw new Error(`choose between 1 and ${MAX_PICKS} forks`);
    return JSON.stringify(picks.map((p) => {
      if (!NAME.test(p.fork || "") || p.fork.split("/").some((x) => x === "." || x === "..") || !SHA.test(p.head || "")) throw new Error("bad pick");
      const commits = p.commits === "all" ? "all" : Array.isArray(p.commits) && p.commits.length >= 1 && p.commits.length <= MAX_COMMITS && p.commits.every((c) => SHA.test(c)) ? p.commits : null;
      if (!commits) throw new Error("bad commit list");
      const word = (v) => String(v || "unknown").replace(/[^A-Za-z0-9 .+-]/g, "").slice(0, 40) || "unknown";
      return { fork: p.fork, head: p.head, commits, licence: word(p.licence), scan: word(p.scan) };
    }));
  }

  /** The start request. `id` names the new branch and lets the page find the run. */
  function dispatchBody({ ref, picks, base, id, dryRun }) {
    if (!/^[\w./-]{1,200}$/.test(ref || "")) throw new Error("bad default branch");
    if (base && !/^[\w./-]{1,200}$/.test(base)) throw new Error("bad base branch");
    if (!/^[a-z0-9-]{8,40}$/.test(id || "")) throw new Error("bad id");
    return { ref, inputs: { picks: picksInput(picks), base: base || "", target: `fork-scout/combine-${id}`, dry_run: dryRun ? "true" : "false", request_id: id }, return_run_details: true };
  }

  const STATUSES = ["clean", "partial", "nothing", "conflicts", "needs-token", "branch-pushed", "error"];
  const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
  /** Reads the combine workflow's one-line result. */
  function parseResult(annotations) {
    const a = (Array.isArray(annotations) ? annotations : []).find((x) => x && x.title === "fork-scout-result");
    if (!a || typeof a.message !== "string") return null;
    let r;
    try { r = JSON.parse(a.message); } catch (e) { return null; }
    if (!r || r.kind !== "combine" || !STATUSES.includes(r.status)) return null;
    const pr = typeof r.pr_url === "string" && /^https:\/\/[^\s"<>]+\/pull\/\d+$/.test(r.pr_url) ? r.pr_url : "";
    const picks = (Array.isArray(r.picks) ? r.picks : []).slice(0, MAX_PICKS).map((p) => ({
      fork: clip(p.fork, 200), mode: p.mode === "chosen" ? "chosen" : "whole", status: clip(p.status, 20), applied: Number(p.applied) || 0, total: Number(p.total) || 0,
      clashFiles: (Array.isArray(p.clash_files) ? p.clash_files : []).slice(0, 10).map((f) => clip(f, 300)),
      skipped: (Array.isArray(p.skipped) ? p.skipped : []).slice(0, 10).map((s) => ({ sha: clip(s && s.sha, 40), files: (Array.isArray(s && s.files) ? s.files : []).slice(0, 5).map((f) => clip(f, 300)) })),
      note: clip(p.note, 200),
    }));
    return { status: r.status, message: clip(r.message, 400), upstream: clip(r.upstream, 200), base: clip(r.base, 200), branch: clip(r.branch, 200), dryRun: r.dry_run === true, prUrl: pr, picks };
  }

  /** Plain words for one pick's outcome. */
  function describePick(p) {
    if (p.status === "applied") return `${p.applied} of ${p.total} commit${p.total === 1 ? "" : "s"} copied.`;
    if (p.status === "partial") return `${p.applied} of ${p.total} copied; ${p.skipped.length} left out because they clash.`;
    if (p.status === "clash") return p.clashFiles.length ? `Left out: it clashes in ${p.clashFiles.length} file${p.clashFiles.length === 1 ? "" : "s"}.` : "Left out: every chosen commit clashes.";
    if (p.status === "skipped") return `Left out: ${p.note || "skipped"}.`;
    return `Not copied: ${p.note || "something went wrong"}.`;
  }

  const api = { WORKFLOW_FILE, WORKFLOW_PATH, VERSION, MAX_PICKS, MAX_COMMITS, licenceCheck, buildWorkflow, workflowVersion, picksInput, dispatchBody,
    parseResult, describePick };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutCombine = api;
})(typeof self !== "undefined" ? self : this);
