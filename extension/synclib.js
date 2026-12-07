/* Keeping a fork up to date with the original project's newest release: the pure parts.
 * The git work runs in a GitHub Actions workflow in the user's own fork (workflows/fork-scout-sync.yml with
 * workflows/sync.sh inside it), because a browser extension cannot run git. These helpers build the exact workflow
 * text, recognise an installed copy, read the result the workflow reports, and describe it in plain words. */
(function (root) {
  const WORKFLOW_FILE = "fork-scout-sync.yml";
  const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`;
  const MARKER = "# fork-scout-sync-workflow version ";
  const VERSION = 1;
  const PLACEHOLDER = "          __SYNC_SCRIPT__";
  const AUTO_VARIABLE = "FORK_SCOUT_AUTO";

  /** The workflow file exactly as it will be added: the template with the script placed inside its run block. */
  function buildWorkflow(template, script) {
    const t = String(template);
    if (!t.includes(PLACEHOLDER) || !t.startsWith(`${MARKER}${VERSION}`)) throw new Error("workflow template is not the expected one");
    const s = String(script).replace(/\r\n/g, "\n").replace(/\n+$/, "");
    if (/\t/.test(s)) throw new Error("the script must not contain tab characters (YAML block)");
    const indented = s.split("\n").map((line) => (line ? `          ${line}` : "")).join("\n");
    return t.replace(PLACEHOLDER, () => indented);
  }

  /** The version number of a fork-scout workflow file, or null when the file is someone else's. */
  function workflowVersion(text) {
    const first = String(text || "").split("\n", 1)[0];
    if (!first.startsWith(MARKER)) return null;
    const v = Number(first.slice(MARKER.length).trim());
    return Number.isInteger(v) && v > 0 ? v : null;
  }

  const STATUSES = ["up-to-date", "clean", "branch-pushed", "conflicts", "pr-exists", "no-release", "needs-token", "error"];
  const clip = (v, n) => String(v == null ? "" : v).slice(0, n);

  /** Reads the workflow's "fork-scout-result" annotation from a check run's annotations. Returns a tidy result or null. */
  function parseResult(annotations) {
    const a = (Array.isArray(annotations) ? annotations : []).find((x) => x && x.title === "fork-scout-result");
    if (!a || typeof a.message !== "string") return null;
    let r;
    try { r = JSON.parse(a.message); } catch (e) { return null; }
    if (!r || typeof r !== "object" || !STATUSES.includes(r.status)) return null;
    const pr = typeof r.pr_url === "string" && /^https:\/\/[^\s"<>]+\/pull\/\d+$/.test(r.pr_url) ? r.pr_url : "";
    return {
      status: r.status, message: clip(r.message, 400), tag: clip(r.tag, 100), upstream: clip(r.upstream, 200), branch: clip(r.branch, 200),
      mode: r.mode === "replay" ? "replay" : "merge", dryRun: r.dry_run === true, ahead: Number(r.ahead) || 0, behind: Number(r.behind) || 0,
      syncBranch: clip(r.sync_branch, 200), prUrl: pr, conflicts: (Array.isArray(r.conflicts) ? r.conflicts : []).slice(0, 50).map((c) => clip(c, 300)),
    };
  }

  /** The request body that starts the workflow. `requestId` lets the page find the run it started. */
  function dispatchBody({ ref, branch, mode, dryRun, requestId }) {
    if (!/^[\w./-]{1,200}$/.test(ref || "")) throw new Error("bad default branch");
    if (branch && !/^[\w./-]{1,200}$/.test(branch)) throw new Error("bad branch");
    if (!["merge", "replay"].includes(mode)) throw new Error("bad mode");
    if (!/^[a-z0-9-]{8,40}$/.test(requestId || "")) throw new Error("bad request id");
    return { ref, inputs: { branch: branch || "", mode, dry_run: dryRun ? "true" : "false", request_id: requestId } };
  }

  /** The run a request started: its title carries the request id (see run-name in the workflow). */
  const findRun = (runs, requestId) => (Array.isArray(runs) ? runs : []).find((r) => r && typeof r.display_title === "string" && r.display_title.includes(requestId)) || null;

  /** Plain words for a workflow result. */
  function describe(r) {
    if (!r) return "No result yet.";
    switch (r.status) {
      case "up-to-date": return `Up to date: your branch already includes release ${r.tag}.`;
      case "clean": return r.dryRun ? `Release ${r.tag} can be brought in without clashes. Nothing was changed (this was a check).`
        : `Release ${r.tag} was brought in on a new branch without clashes. Merge the pull request to update your branch.`;
      case "branch-pushed": return `Release ${r.tag} was brought in on the branch ${r.syncBranch} without clashes. This repository does not let workflows open pull requests, so open it below.`;
      case "conflicts": return `Release ${r.tag} clashes with your changes in ${r.conflicts.length} file${r.conflicts.length === 1 ? "" : "s"}. Nothing was changed.`;
      case "pr-exists": return `A pull request bringing in release ${r.tag} is already open.`;
      case "no-release": return "The original project has not published a release yet.";
      case "needs-token": return "This release changes GitHub workflow files, which the built-in token cannot push. Add a FORK_SCOUT_TOKEN secret with workflow permission.";
      default: return r.message || "The workflow could not finish.";
    }
  }

  /** Plain words for the workflow's state as GitHub reports it (null when it is not installed). */
  function workflowState(state) {
    switch (state) {
      case "active": return { ok: true, text: "On." };
      case "disabled_fork": return { ok: false, text: "GitHub keeps Actions off in new forks until you turn them on. Use \"Turn on\" below, or the fork's Actions tab." };
      case "disabled_inactivity": return { ok: false, text: "GitHub paused it because the repository had no activity for 60 days. Use \"Turn on\" below." };
      case "disabled_manually": return { ok: false, text: "Turned off in the repository's Actions settings. Use \"Turn on\" below." };
      default: return { ok: false, text: "Not installed." };
    }
  }

  /** UTF-8 text to the base64 GitHub's contents API expects, and back. */
  function toBase64(text) {
    const bytes = new TextEncoder().encode(String(text));
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function fromBase64(b64) {
    const bin = atob(String(b64 || "").replace(/\s+/g, ""));
    return new TextDecoder("utf-8").decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  }

  const api = { WORKFLOW_FILE, WORKFLOW_PATH, VERSION, AUTO_VARIABLE, STATUSES, buildWorkflow, workflowVersion, parseResult, dispatchBody,
    findRun, describe, workflowState, toBase64, fromBase64 };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutSync = api;
})(typeof self !== "undefined" ? self : this);
