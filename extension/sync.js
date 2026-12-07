/* The "keep forks up to date" page. Shows one of the user's forks against the original project's newest release,
 * and offers the few changes fork-scout can make there, each as a plan built and stored by the background worker,
 * shown in full here, and sent unchanged only after the user confirms. Text from GitHub is inserted as plain text. */
(async function () {
  const Hosts = self.ForkScoutHosts;
  const Core = self.ForkScoutCore;
  const Sync = self.ForkScoutSync;
  const $ = (id) => document.getElementById(id);
  const send = (msg) => chrome.runtime.sendMessage(msg).then((r) => r || { ok: false, error: "No answer from fork-scout." },
    () => ({ ok: false, error: "fork-scout is not responding. Reload this page." }));
  let sites = [{ id: Hosts.GITHUB_ID, web: Hosts.GITHUB.web }];
  let st = null; // the last status
  let mode = "merge";
  let following = null; // the run being followed

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) (k === "class" ? (n.className = v) : n.setAttribute(k, v));
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const link = (href, text) => { const a = el("a", { href: href || "#" }); a.textContent = text; return a; };
  const btn = (text, cls = "secondary") => el("button", { type: "button", class: cls }, text);
  const siteId = () => $("site").value || Hosts.GITHUB_ID;
  const badge = (verdict) => {
    const [cls, text] = verdict === "DO NOT FORK" ? ["bad", "Serious flags"] : verdict === "REVIEW BEFORE FORKING" ? ["check", "Check before taking"] : ["ok", "No red flags found"];
    return el("span", { class: `badge ${cls}` }, text);
  };

  // ------------------------------------------------------------ confirmation

  /** Shows a plan: what it does in words, then each exact request, then (for setup) the whole workflow file. */
  function confirmPlan(plan, title, okText) {
    return new Promise((resolve) => {
      const ok = el("button", { type: "button" }, okText);
      const cancel = btn("Cancel");
      const box = el("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": title }, el("h2", {}, title),
        el("ul", {}, ...plan.summary.map((s) => el("li", {}, s))),
        el("p", { class: "muted" }, `Exactly ${plan.steps.length === 1 ? "one request is" : `${plan.steps.length} requests are`} sent, with your token for keeping forks up to date:`));
      for (const s of plan.steps) {
        box.append(el("div", { class: "request" }, `${s.method} ${s.url}`));
        if (s.body) box.append(el("pre", {}, s.body));
      }
      if (plan.workflowText) box.append(el("details", { open: "" }, el("summary", {}, `The file that will be added: ${Sync.WORKFLOW_PATH}`), el("pre", {}, plan.workflowText)));
      const overlay = el("div", { class: "overlay" }, box);
      const close = (v) => { overlay.remove(); document.removeEventListener("keydown", onKey); resolve(v); };
      const onKey = (e) => { if (e.key === "Escape") close(false); };
      ok.addEventListener("click", () => close(true));
      cancel.addEventListener("click", () => close(false));
      box.append(el("div", { class: "buttons" }, cancel, ok));
      document.addEventListener("keydown", onKey);
      document.body.append(overlay);
      cancel.focus();
    });
  }

  const TITLES = {
    install: ["Set up the sync workflow?", "Add the workflow"], enable: ["Turn on the sync workflow?", "Turn it on"],
    check: ["Check for clashes?", "Start the check"], update: ["Bring in the release?", "Start the update"],
    "auto-on": ["Check every day?", "Turn on daily checks"], "auto-off": ["Stop daily checks?", "Stop them"],
    "open-pr": ["Open the pull request?", "Open it"],
  };

  async function act(action) {
    $("status").className = "muted";
    $("status").textContent = "Preparing...";
    const plan = await send({ type: "sync-plan", site: siteId(), repo: st.repo, branch: st.branch, mode, action });
    if (!plan.ok) { $("status").className = "err"; $("status").textContent = plan.error; return; }
    $("status").textContent = "";
    const [title, okText] = TITLES[action];
    if (!(await confirmPlan(plan, title, okText))) return;
    $("status").textContent = "Sending...";
    const res = await send({ type: "sync-run", site: siteId(), planId: plan.planId });
    if (!res.ok) { $("status").className = "err"; $("status").textContent = res.error; return; }
    if (action === "check" || action === "update") {
      following = { runId: res.runId, requestId: res.requestId, started: Date.now() };
      $("status").textContent = "Started on GitHub. Waiting for the run...";
      return followRun();
    }
    $("status").textContent = "Done. Reading the new state...";
    await look(true);
    $("status").className = "good";
    if (action === "open-pr" && res.prUrl) $("status").replaceChildren("Pull request opened: ", link(res.prUrl, res.prUrl));
    else $("status").textContent = "Done.";
  }

  /** Polls the run the page started until it finishes (about a minute), then shows its result. */
  async function followRun() {
    const f = following;
    while (following === f) {
      await new Promise((r) => setTimeout(r, 5000));
      if (following !== f) return;
      const r = await send({ type: "sync-run-status", site: siteId(), repo: st.repo, runId: f.runId, requestId: f.requestId });
      if (!r.ok) { $("status").className = "err"; $("status").textContent = r.error; following = null; return; }
      const secs = Math.round((Date.now() - f.started) / 1000);
      if (r.waiting || r.run.status !== "completed") {
        $("status").textContent = `Running on GitHub (${secs} seconds)...`;
        if (secs > 600) { $("status").textContent = "The run is taking longer than expected. Check it on GitHub."; following = null; return; }
        continue;
      }
      following = null;
      $("status").textContent = "The run finished. Reading its result...";
      await look(true);
      // GitHub's list of runs can lag a few seconds behind; show the run this page followed, not the list's newest.
      if (st && (!st.lastRun || st.lastRun.id !== r.run.id)) { st.lastRun = r.run; render(); }
      $("status").textContent = "";
      return;
    }
  }

  // ------------------------------------------------------------ the card

  function resultBox(run) {
    if (!run) return null;
    const box = el("div", { class: "result" }, el("strong", {}, "Last run: "),
      run.result ? Sync.describe(run.result) : `The run ended with "${run.conclusion || run.status}" and did not report a result. See its log.`);
    const r = run.result;
    if (r && r.conflicts.length) box.append(el("div", {}, "Files that clash:"), el("ul", {}, ...r.conflicts.map((c) => el("li", {}, el("code", {}, c)))),
      el("div", { class: "muted" }, "Combine these by hand (or ask for help), or keep your branch as it is. Replay mode may clash in different places."));
    if (r && r.prUrl) box.append(el("div", {}, "Pull request: ", link(r.prUrl, r.prUrl)));
    if (r && r.status === "branch-pushed") {
      const compare = `${st.web}/${st.repo}/compare/${encodeURIComponent(r.branch)}...${encodeURIComponent(r.syncBranch)}?expand=1`;
      const open = btn("Open the pull request...", "");
      open.addEventListener("click", () => act("open-pr"));
      box.append(el("div", { class: "line" }, open, link(compare, "or open it on GitHub")));
    }
    const meta = [];
    if (run.when) meta.push(Core.dateAndAge(run.when));
    box.append(el("div", { class: "muted" }, meta.join(" · "), run.url ? " · " : "", run.url ? link(run.url, "run log on GitHub") : ""));
    return box;
  }

  function render() {
    const c = el("div", { class: "card" });
    c.append(el("h2", {}, st.upstream ? `${st.repo}, following ${st.upstream}` : st.repo));
    if (!st.upstream) {
      c.append(el("p", {}, "This repository is not a fork, so fork-scout cannot tell which original to follow. (If it should follow one, set the repository variable FORK_SCOUT_UPSTREAM to owner/name.)"));
      $("card").replaceChildren(c);
      return;
    }
    if (st.release) {
      c.append(el("div", { class: "row" }, "Newest release of the original: ", st.release.url ? link(st.release.url, st.release.name || st.release.tag) : st.release.name,
        st.release.published ? `, ${Core.dateAndAge(st.release.published)}` : ""));
    } else c.append(el("div", { class: "row muted" }, st.releaseError || "No release found."));
    if (st.compareError) c.append(el("div", { class: "row muted" }, st.compareError));
    else if (st.release && st.ahead != null) {
      c.append(el("div", { class: "row" }, st.upToDate ? el("span", { class: "good" }, `Your branch ${st.branch} already includes ${st.release.tag}.`)
        : `Your branch ${st.branch} has ${st.ahead} commit${st.ahead === 1 ? "" : "s"} of its own and is ${st.behind} commit${st.behind === 1 ? "" : "s"} behind ${st.release.tag}.`));
    }
    if (st.releaseScan) {
      const s = st.releaseScan;
      const d = el("details", {}, el("summary", {}, `What ${st.release.tag} changed since your fork's starting point: ${s.files} file${s.files === 1 ? "" : "s"}. Pattern scan: `, badge(s.verdict)));
      if (s.findings.length) d.append(el("ul", {}, ...s.findings.map(([sev, label, file, line]) => el("li", {}, `${sev}: ${label} in ${file}${line ? ":" + line : ""}`))));
      else d.append(el("div", { class: "muted" }, "Nothing flagged. A clean result means no red flags found, not that the release is safe."));
      c.append(d);
    }

    const wf = st.workflow;
    const state = wf.ours ? Sync.workflowState(wf.state) : null;
    c.append(el("div", { class: "row" }, "Sync workflow: ", !wf.installed ? "not set up yet." : !wf.ours ? el("span", { class: "err" }, "a different file already uses its name, so fork-scout will not touch it.")
      : `set up${wf.current ? "" : " (a newer version is available)"}. ${state.text}`));
    if (wf.ours) {
      const auto = el("input", { type: "checkbox", id: "auto" });
      auto.checked = !!st.auto;
      auto.disabled = st.auto === null;
      auto.addEventListener("change", () => { const want = auto.checked; auto.checked = !want; act(want ? "auto-on" : "auto-off"); });
      c.append(el("label", { class: "row", for: "auto", style: "display:flex;gap:8px;align-items:center" }, auto,
        el("span", {}, "Every day, if the original has a new release, bring it in on a new branch and open a pull request (never merged by itself).")));
      if (st.auto === null) c.append(el("div", { class: "muted" }, "The token cannot read this repository's variables, so the daily switch is unavailable."));
    }

    const modeSel = el("select", { "aria-label": "How to bring the release in" },
      el("option", { value: "merge" }, "Merge the release in (recommended, keeps history)"), el("option", { value: "replay" }, "Replay my commits on top of the release"));
    modeSel.value = mode;
    modeSel.addEventListener("change", () => (mode = modeSel.value));
    const actions = el("div", { class: "line" });
    const add = (text, action, primary = false, enabled = true, why = "") => {
      const b = btn(text, primary ? "" : "secondary");
      b.disabled = !enabled || !!following;
      if (why) b.title = why;
      b.addEventListener("click", () => act(action));
      actions.append(b);
    };
    const tokenWhy = !st.hasSyncToken ? "Add a token for keeping forks up to date in Settings" : !st.canPush ? "That token cannot change this repository" : "";
    const can = !tokenWhy;
    if (!wf.ours || !wf.current) add(wf.installed ? "Update the sync workflow..." : "Set up the sync workflow...", "install", !wf.installed, can && (!wf.installed || wf.ours), tokenWhy);
    if (wf.ours && state && !state.ok) add("Turn on...", "enable", true, can, tokenWhy);
    if (wf.ours) {
      const ready = can && state && state.ok;
      add("Check for clashes...", "check", false, ready && !st.upToDate, st.upToDate ? "Already up to date" : tokenWhy);
      add("Update now...", "update", true, ready && !st.upToDate, st.upToDate ? "Already up to date" : tokenWhy);
    }
    c.append(el("div", { class: "line" }, el("span", { class: "muted" }, "How:"), modeSel), actions);
    if (!st.hasSyncToken) {
      const s = btn("Open Settings", "secondary small");
      s.addEventListener("click", () => chrome.runtime.openOptionsPage());
      c.append(el("div", { class: "muted" }, `To make changes, add a token for keeping your forks up to date on ${st.site} in Settings. `, s));
    }
    if (st.runningNow && !following) c.append(el("div", { class: "muted" }, "A sync run is in progress on GitHub right now."));
    const rb = resultBox(st.lastRun);
    if (rb) c.append(rb);
    c.append(el("p", { class: "muted" }, "The workflow is a short file you can read in full before it is added. It runs on GitHub, never on this computer, and nothing from the original project is run by fork-scout."));
    $("card").replaceChildren(c);
  }

  async function look(quiet = false) {
    const repo = $("repo").value.trim();
    if (!Hosts.isRepoName(repo)) { $("status").className = "err"; $("status").textContent = "Type your fork like owner/name."; return; }
    if (!quiet) { $("status").className = "muted"; $("status").textContent = "Reading the fork and the original's newest release..."; }
    history.replaceState(null, "", `?${new URLSearchParams({ site: siteId(), repo, ...($("branch").value.trim() ? { branch: $("branch").value.trim() } : {}) })}`);
    const res = await send({ type: "sync-status", site: siteId(), repo, branch: $("branch").value.trim() });
    if (!res.ok) { $("status").className = "err"; $("status").textContent = res.error; $("card").replaceChildren(); return; }
    st = res;
    if (!quiet) $("status").textContent = "";
    render();
  }

  // Quick picks: watched repositories that are forks (from release alerts).
  async function drawPicks() {
    const w = await send({ type: "watch-list" });
    const forks = (w.ok ? w.watches : []).filter((x) => x.repo !== x.upstream);
    $("picks").replaceChildren(...forks.map((x) => {
      const b = btn(x.repo, "secondary small");
      b.addEventListener("click", () => { $("site").value = x.site; $("repo").value = x.repo; $("branch").value = ""; look(); });
      return b;
    }));
  }

  $("form").addEventListener("submit", (e) => { e.preventDefault(); look(); });
  $("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("resultsBtn").addEventListener("click", () => { location.href = `results.html?${new URLSearchParams({ site: siteId() })}`; });

  const params = new URLSearchParams(location.search);
  const caps = await send({ type: "capabilities", site: params.get("site") || Hosts.GITHUB_ID });
  if (caps.ok) sites = caps.sites;
  $("site").replaceChildren(...sites.map((s) => el("option", { value: s.id }, s.id)));
  $("site").value = caps.ok ? caps.site : Hosts.GITHUB_ID;
  $("site").hidden = sites.length < 2;
  drawPicks();
  if (params.get("repo")) { $("repo").value = params.get("repo"); $("branch").value = params.get("branch") || ""; look(); }
})();
