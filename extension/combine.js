/* The combine page. Shows the original, your fork to combine into, its workflow, and each chosen fork (licence check,
 * fresh scan, whole fork or chosen commits). Every change is a plan built and stored by the background worker, shown in
 * full here, and sent unchanged after you confirm. There is deliberately no button to open a pull request: one opened
 * with your token would run your repository's own checks, with its secrets, on code copied from strangers, so the page
 * links to GitHub and says so. Text from GitHub is inserted as plain text. */
(async function () {
  const Core = self.ForkScoutCore;
  const Combine = self.ForkScoutCombine;
  const $ = (id) => document.getElementById(id);
  const send = (msg) => chrome.runtime.sendMessage(msg).then((r) => r || { ok: false, error: "No answer from fork-scout." },
    () => ({ ok: false, error: "fork-scout is not responding. Reload this page." }));
  const params = new URLSearchParams(location.search);
  const site = params.get("site") || "github.com";
  const repo = params.get("repo") || "";
  const forks = (params.get("forks") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, Combine.MAX_PICKS);
  let dest = params.get("dest") || "";
  let st = null;
  const choice = new Map(); // fork -> { mode, commits: Set, acceptScan, acceptLicence }
  let following = null;

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) (k === "class" ? (n.className = v) : n.setAttribute(k, v));
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const link = (href, text) => { const a = el("a", { href: href || "#" }); a.textContent = text; return a; };
  const btn = (text, primary = false) => el("button", { type: "button", class: primary ? "" : "secondary" }, text);
  const say = (text, cls = "muted") => { $("status").className = cls; $("status").textContent = text; };
  const scanBadge = (v) => el("span", { class: `badge ${v === "DO NOT FORK" ? "bad" : v === "REVIEW BEFORE FORKING" ? "check" : "ok"}` },
    v === "DO NOT FORK" ? "Serious flags" : v === "REVIEW BEFORE FORKING" ? "Check before copying" : "No red flags found");

  function confirmPlan(plan, title, okText) {
    return new Promise((resolve) => {
      const ok = el("button", { type: "button" }, okText);
      const cancel = btn("Cancel");
      const box = el("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": title }, el("h2", {}, title),
        el("ul", {}, ...plan.summary.map((s) => el("li", {}, s))),
        el("p", { class: "muted" }, `Exactly ${plan.steps.length === 1 ? "one request is" : `${plan.steps.length} requests are`} sent:`));
      for (const s of plan.steps) { box.append(el("div", { class: "request" }, `${s.method} ${s.url}`)); if (s.body) box.append(el("pre", {}, s.body)); }
      if (plan.workflowText) box.append(el("details", { open: "" }, el("summary", {}, `The file that will be added: ${Combine.WORKFLOW_PATH}`), el("pre", {}, plan.workflowText)));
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

  const TITLES = { "fork-original": ["Fork the original?", "Create my fork"], install: ["Set up the combine workflow?", "Add the workflow"],
    enable: ["Turn on the combine workflow?", "Turn it on"], check: ["Check which changes apply?", "Start the check"], create: ["Create the combined branch?", "Create it"] };

  /** The picks as the background expects them, from the page's choices. */
  function wantedPicks() {
    return st.picks.filter((p) => !p.error && choice.get(p.fork) && choice.get(p.fork).include).map((p) => {
      const c = choice.get(p.fork);
      return { fork: p.fork, head: p.head, commits: c.mode === "all" ? "all" : p.commits.filter((x) => c.commits.has(x.sha)).map((x) => x.sha), acceptScan: c.acceptScan, acceptLicence: c.acceptLicence };
    });
  }

  async function act(action) {
    say("Checking everything again...");
    const plan = await send({ type: "combine-plan", site, repo, dest: st.dest ? st.dest.repo : dest, action, picks: wantedPicks() });
    if (!plan.ok) return say(plan.error, "err");
    say("");
    const [title, okText] = TITLES[action];
    if (!(await confirmPlan(plan, title, okText))) return;
    say("Sending...");
    const res = await send({ type: "sync-run", site, planId: plan.planId });
    if (!res.ok) return say(res.error, "err");
    if (action === "check" || action === "create") {
      following = { runId: res.runId, requestId: res.requestId, started: Date.now() };
      say("Started on GitHub. Waiting for the run...");
      return followRun();
    }
    say("Done. Reading the new state...");
    await load(true);
    say("Done.", "good");
  }

  async function followRun() {
    const f = following;
    while (following === f) {
      await new Promise((r) => setTimeout(r, 5000));
      if (following !== f) return;
      const r = await send({ type: "sync-run-status", site, repo: st.dest.repo, runId: f.runId, requestId: f.requestId, workflow: "combine" });
      if (!r.ok) { following = null; return say(r.error, "err"); }
      const secs = Math.round((Date.now() - f.started) / 1000);
      if (r.waiting || r.run.status !== "completed") { say(`Running on GitHub (${secs} seconds)...`); if (secs > 900) { following = null; say("The run is taking longer than expected. Check it on GitHub."); } continue; }
      following = null;
      say("The run finished. Reading its result...");
      await load(true);
      if (st && (!st.lastRun || st.lastRun.id !== r.run.id)) { st.lastRun = r.run; render(); }
      say("");
      return;
    }
  }

  function resultBox(run) {
    if (!run) return null;
    const r = run.result;
    const box = el("div", { class: "result" }, el("strong", {}, "Last run: "), r ? r.message : `The run ended with "${run.conclusion || run.status}" and did not report a result. See its log.`);
    if (r) {
      box.append(el("ul", {}, ...r.picks.map((p) => el("li", {}, el("strong", {}, p.fork), `: ${Combine.describePick(p)}`,
        p.clashFiles.length ? el("div", { class: "muted" }, `Clashes in: ${p.clashFiles.join(", ")}`) : null,
        p.skipped.length ? el("div", { class: "muted" }, `Left out: ${p.skipped.map((s) => `${s.sha.slice(0, 10)} (${s.files.join(", ")})`).join("; ")}`) : null))));
      if (!r.dryRun && (r.status === "clean" || r.status === "partial" || r.status === "branch-pushed")) {
        const branchUrl = `${st.web}/${st.dest.repo}/tree/${r.branch.split("/").map(encodeURIComponent).join("/")}`;
        const compare = `${st.web}/${st.dest.repo}/compare/${encodeURIComponent(st.dest.defaultBranch)}...${r.branch.split("/").map(encodeURIComponent).join("/")}?expand=1`;
        box.append(el("div", {}, "The combined branch: ", link(branchUrl, r.branch), ". Read its FORK-SCOUT-PROVENANCE.md and the changes first."));
        if (r.prUrl) box.append(el("div", {}, "Pull request (opened by the workflow): ", link(r.prUrl, r.prUrl)));
        else box.append(el("div", {}, link(compare, "Open a pull request on GitHub"),
          el("div", { class: "muted" }, "fork-scout does not open it for you: a pull request opened with your account runs your repository's own checks, with its secrets, on these copied commits. Review the branch first.")));
      }
    }
    box.append(el("div", { class: "muted" }, run.when ? Core.dateAndAge(run.when) : "", run.url ? " · " : "", run.url ? link(run.url, "run log on GitHub") : ""));
    return box;
  }

  function pickCard(p) {
    if (p.error) return el("div", { class: "card" }, el("h3", {}, p.fork), el("div", { class: "err" }, p.error));
    if (!choice.has(p.fork)) choice.set(p.fork, { include: true, mode: "all", commits: new Set(p.commits.filter((c) => !c.merge).map((c) => c.sha)), acceptScan: false, acceptLicence: false });
    const c = choice.get(p.fork);
    const include = el("input", { type: "checkbox" });
    include.checked = c.include;
    include.addEventListener("change", () => { c.include = include.checked; });
    const lic = p.licenceCheck;
    const card = el("div", { class: "card" },
      el("label", { class: "check" }, include, el("span", {}, el("strong", {}, p.fork), ` · ${p.ahead} commit${p.ahead === 1 ? "" : "s"} of its own, ${p.behind} behind the original`)),
      el("div", { class: "line" }, el("span", { class: `badge ${lic.level}` }, `Licence: ${p.licence}`), el("span", {}, lic.text)),
      el("div", { class: "line" }, scanBadge(p.scan.verdict), el("span", { class: "muted" }, `${p.scan.counts.HIGH} serious, ${p.scan.counts.MEDIUM} to check, across the whole fork's changes`)));
    if (p.scan.findings.length) card.append(el("details", {}, el("summary", {}, "Scan details"), el("ul", {}, ...p.scan.findings.map(([sev, label, file, line]) => el("li", {}, `${sev}: ${label} in ${file}${line ? ":" + line : ""}`)))));
    if (p.tooMany) card.append(el("div", { class: "err" }, `More than ${Combine.MAX_COMMITS} commits of its own: too many to copy safely.`));

    const name = `mode-${p.fork}`;
    const whole = el("input", { type: "radio", name, value: "all" });
    const chosen = el("input", { type: "radio", name, value: "chosen" });
    whole.checked = c.mode === "all";
    chosen.checked = c.mode !== "all";
    const list = el("div", { class: "commits" });
    list.hidden = c.mode === "all";
    for (const cm of p.commits) {
      const box = el("input", { type: "checkbox" });
      box.checked = c.commits.has(cm.sha);
      box.disabled = cm.merge;
      box.addEventListener("change", () => { if (box.checked) c.commits.add(cm.sha); else c.commits.delete(cm.sha); });
      list.append(el("label", {}, box, el("code", {}, cm.sha.slice(0, 7)), el("span", {}, cm.title), el("span", { class: "muted" }, cm.merge ? "(merge commit: its changes come through the others)" : `by ${cm.author}`)));
    }
    whole.addEventListener("change", () => { c.mode = "all"; render(); });
    chosen.addEventListener("change", () => { c.mode = "chosen"; render(); });
    card.append(el("div", { class: "line" }, el("label", {}, whole, " The whole fork"), el("label", {}, chosen, " Only the commits I choose")), list,
      el("div", { class: "muted" }, "Chosen commits are scanned one by one when you start, because a commit on its own can contain lines the fork later removed."));
    if (p.scan.verdict === "REVIEW BEFORE FORKING" || c.mode !== "all") {
      const a = el("input", { type: "checkbox" });
      a.checked = c.acceptScan;
      a.addEventListener("change", () => { c.acceptScan = a.checked; });
      card.append(el("label", { class: "check" }, a, el("span", {}, "I have read the items the scan raised for this fork and accept them.")));
    }
    if (lic.level === "block" && !lic.final) {
      const a = el("input", { type: "checkbox" });
      a.checked = c.acceptLicence;
      a.addEventListener("change", () => { c.acceptLicence = a.checked; });
      card.append(el("label", { class: "check" }, a, el("span", {}, "I have checked this fork's licence against the original's and accept the responsibility for combining them.")));
    }
    return card;
  }

  function render() {
    const out = [];
    const head = el("div", { class: "card" }, el("h2", {}, `Combining into a copy of ${st.original}`),
      el("div", {}, `The original's licence: ${st.originalLicence}. New branches start from its newest ${st.base}.`));
    const actions = el("div", { class: "line" });
    const add = (text, action, primary, why) => { const b = btn(text, primary); b.disabled = !!why || !!following; if (why) b.title = why; b.addEventListener("click", () => act(action)); actions.append(b); };
    if (!st.hasSyncToken) head.append(el("div", { class: "err" }, "Add a token for keeping your forks up to date in Settings; combining uses it too."));
    else if (!st.dest) {
      head.append(el("div", {}, `You do not have a fork of ${st.original} yet. Combined changes go onto a new branch of your own fork.`));
      add("Fork the original...", "fork-original", true, st.hasForkToken ? "" : "Add a token that can create forks in Settings");
    } else {
      const wf = st.workflow;
      const state = wf.ours ? self.ForkScoutSync.workflowState(wf.state) : null;
      head.append(el("div", {}, "Your fork: ", link(`${st.web}/${st.dest.repo}`, st.dest.repo), st.dest.canPush ? "" : el("span", { class: "err" }, " (your token cannot change it)")),
        el("div", {}, "Combine workflow: ", !wf.installed ? "not set up yet." : !wf.ours ? el("span", { class: "err" }, "a different file already uses its name.") : `set up${wf.current ? "" : " (a newer version is available)"}. ${state.text}`));
      if (!wf.ours || !wf.current) add(wf.installed ? "Update the combine workflow..." : "Set up the combine workflow...", "install", !wf.installed, wf.installed && !wf.ours ? "Not a fork-scout file" : "");
      if (wf.ours && state && !state.ok) add("Turn on...", "enable", true, "");
      if (wf.ours) {
        add("Check which changes apply...", "check", false, state && state.ok ? "" : "Turn the workflow on first");
        add("Create the combined branch...", "create", true, state && state.ok ? "" : "Turn the workflow on first");
      }
    }
    head.append(actions);
    out.push(head);
    if (st.lastRun) out.push(el("div", { class: "card" }, resultBox(st.lastRun)));
    out.push(el("h2", { style: "margin-top:18px" }, `The forks to combine (${st.picks.length})`));
    if (!st.picks.length) out.push(el("p", { class: "muted" }, "None chosen. Go back to the fork results and tick the forks to combine."));
    for (const p of st.picks) out.push(pickCard(p));
    $("page").replaceChildren(...out);
  }

  async function load(quiet = false) {
    if (!quiet) say("Reading the original, your fork and each chosen fork...");
    const res = await send({ type: "combine-status", site, repo, dest, forks });
    if (!res.ok) { say(res.error, "err"); $("page").replaceChildren(); return; }
    st = res;
    if (st.dest) dest = st.dest.repo;
    if (!quiet) say("");
    render();
  }

  $("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("resultsBtn").addEventListener("click", () => { location.href = `results.html?${new URLSearchParams({ site, repo })}`; });
  if (!repo) return say("Open this page from the fork results: tick the forks to combine, then press Combine selected.", "err");
  load();
})();
