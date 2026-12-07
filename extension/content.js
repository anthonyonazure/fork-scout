/* fork-scout page panel, on github.com and on any enterprise site added in Settings.
 * A small floating icon on repository pages opens a panel listing the repo's forks, each with a safety scan.
 * The panel can be rolled up to its title bar or minimized back to the icon, and remembers that per site.
 * It scans only when it is open and the repo changes (or when asked), and reuses remembered answers.
 * Everything that comes from a fork (names, commit titles, file names) is inserted as plain text, never as HTML.
 * This script never touches extension storage or keys: it asks the background worker for everything. */
(function () {
  if (window.__forkScoutPanel) return;
  window.__forkScoutPanel = true;
  const Scan = self.ForkScoutScan;
  const Core = self.ForkScoutCore;
  const Hosts = self.ForkScoutHosts;

  let R = null;
  let cfg = null;
  const ui = { state: "minimized", showUntouched: false };
  let target = null; // { owner, repo, key }
  let lastKey;
  let current = null; // what the panel shows for the current repo
  const results = new Map(); // repo key -> finished scan, for this page's lifetime
  let scanSeq = 0;
  let busy = false;
  let dom = null;

  async function send(msg) {
    try { return (await chrome.runtime.sendMessage(msg)) || { ok: false, error: "No answer from fork-scout." }; } catch (e) {
      return { ok: false, gone: true, error: "fork-scout was updated or turned off. Reload this page." };
    }
  }

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) (k === "class" ? (n.className = v) : n.setAttribute(k, v));
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };

  // Design 3 of the icon (assets/icons/design-3.svg), drawn inline so no page rule can block an image file.
  // Its gradient names are unusual so they cannot collide with anything else in the panel.
  const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><defs><radialGradient id="fsRadarBg" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#1e3a5f"/><stop offset="1" stop-color="#0b1220"/></radialGradient><linearGradient id="fsRadarSweep" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#38bdf8" stop-opacity="0"/><stop offset="1" stop-color="#38bdf8" stop-opacity="0.75"/></linearGradient></defs><circle cx="64" cy="64" r="60" fill="url(#fsRadarBg)" stroke="#38bdf8" stroke-width="6"/><circle cx="64" cy="64" r="36" fill="none" stroke="#38bdf8" stroke-opacity="0.45" stroke-width="4"/><path d="M64 64 L64 4 A60 60 0 0 1 118 38 Z" fill="url(#fsRadarSweep)"/><g fill="none" stroke="#e0f2fe" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"><path d="M52 100 V78 C52 66 36 64 36 50"/><path d="M52 78 C52 66 76 64 82 48"/></g><circle cx="52" cy="102" r="8" fill="#e0f2fe"/><circle cx="36" cy="44" r="9" fill="#e0f2fe"/><circle cx="84" cy="42" r="11" fill="#facc15"/></svg>`;
  const svg = (source, size) => {
    const node = document.importNode(new DOMParser().parseFromString(source, "image/svg+xml").documentElement, true);
    node.setAttribute("width", size);
    node.setAttribute("height", size);
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  const CHEVRON_UP = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3.5 10 L8 5.5 L12.5 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const CHEVRON_DOWN = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3.5 6 L8 10.5 L12.5 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const MINIMIZE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3.5 12 H12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;

  /** The repository this page belongs to (any page inside it: code, issues, pull requests), or null. */
  function repoOnThisPage() {
    const meta = document.querySelector('meta[name="octolytics-dimension-repository_nwo"]');
    const found = Hosts.repoFromPath(location.pathname);
    if (!meta || !found || meta.content.toLowerCase() !== `${found.owner}/${found.repo}`.toLowerCase()) return null;
    const [owner, repo] = meta.content.split("/");
    return { owner, repo, key: `${location.host}/${meta.content.toLowerCase()}` };
  }

  /** Follows GitHub's own light or dark setting, falling back to the system's. */
  function theme() {
    const mode = document.documentElement.getAttribute("data-color-mode");
    if (mode === "dark" || mode === "light") return mode;
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  const CSS = `
    :host { all: initial; }
    :host { --bg: #ffffff; --fg: #1f2328; --muted: #59636e; --line: #d1d9e0; --bar: #f6f8fa; --accent: #0969da; --hover: #f3f6f9;
            --okbg: #dafbe1; --okfg: #116329; --warnbg: #fff8c5; --warnfg: #7d4e00; --badbg: #ffebe9; --badfg: #a40e26; --copybg: #eff2f5; }
    :host([data-theme="dark"]) { --bg: #0d1117; --fg: #e6edf3; --muted: #9198a1; --line: #3d444d; --bar: #151b23; --accent: #4493f8; --hover: #161b22;
            --okbg: #12261e; --okfg: #7ee2a8; --warnbg: #2d2a12; --warnfg: #e3b341; --badbg: #2c1618; --badfg: #ff8182; --copybg: #21262d; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
    [hidden] { display: none !important; }
    .launcher { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; width: 48px; height: 48px; padding: 0; border: 0; border-radius: 50%;
                background: transparent; cursor: pointer; box-shadow: 0 6px 18px rgba(0,0,0,.35); }
    .launcher svg { display: block; border-radius: 50%; }
    .launcher:focus-visible, button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .launcher .count { position: absolute; top: -6px; right: -6px; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: #fbbf24;
                       color: #0f172a; font-size: 12px; font-weight: 700; line-height: 20px; text-align: center; }
    .panel { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; width: min(600px, calc(100vw - 32px)); max-height: 72vh; display: flex; flex-direction: column;
             border-radius: 12px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); box-shadow: 0 10px 34px rgba(0,0,0,.35); font-size: 14px; line-height: 1.45; overflow: hidden; }
    .panel.rolled { max-height: none; }
    .bar { display: flex; align-items: center; gap: 8px; padding: 8px 8px 8px 12px; background: var(--bar); border-bottom: 1px solid var(--line); user-select: none; }
    .panel.rolled .bar { border-bottom: 0; }
    .bar .title { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: default; }
    .bar .chip { font-size: 12px; color: var(--muted); white-space: nowrap; }
    .bar .grow { flex: 1; }
    .ctl { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 1px solid transparent; border-radius: 6px;
           background: transparent; color: var(--muted); cursor: pointer; }
    .ctl:hover { background: var(--hover); color: var(--fg); border-color: var(--line); }
    .body { overflow: auto; padding: 10px 14px 12px; }
    .tools { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 6px; }
    .tools label { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; color: var(--muted); cursor: pointer; }
    .btn { border: 1px solid var(--accent); background: transparent; color: var(--accent); border-radius: 6px; padding: 3px 10px; cursor: pointer; font-size: 13px; }
    .btn:hover { background: var(--hover); }
    .btn:disabled { opacity: .5; cursor: not-allowed; }
    .status { font-size: 13px; color: var(--muted); margin: 4px 0 2px; }
    .status.err { color: var(--badfg); }
    .row { border-top: 1px solid var(--line); padding: 9px 6px; margin: 0 -6px; border-radius: 6px; cursor: pointer; }
    .row:hover { background: var(--hover); }
    .head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
    a.name { color: var(--accent); font-weight: 600; text-decoration: none; }
    a.name:hover { text-decoration: underline; }
    .muted { color: var(--muted); font-size: 13px; }
    .badge { padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .ok { background: var(--okbg); color: var(--okfg); } .check { background: var(--warnbg); color: var(--warnfg); } .bad { background: var(--badbg); color: var(--badfg); }
    .copy { background: var(--copybg); color: var(--muted); }
    ul { margin: 4px 0 0 18px; padding: 0; } details { margin-top: 4px; } details summary { cursor: pointer; font-size: 13px; }
    .note { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
  `;

  function badge(verdict) {
    const [cls, text] = verdict === "DO NOT FORK" ? ["bad", "Serious flags"]
      : verdict === "REVIEW BEFORE FORKING" ? ["check", "Check before copying"] : ["ok", "No red flags found"];
    return el("span", { class: `badge ${cls}` }, text);
  }

  /** A click on a fork goes to its page: same tab, or a new tab with Cmd, Ctrl, Shift or the middle button. */
  function openFork(e, url) {
    if (e.defaultPrevented || !url) return;
    if (e.target.closest && e.target.closest("a, button, summary, details, input, label")) return; // these do their own job
    if (String(window.getSelection() || "")) return; // selecting text is not a click
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) window.open(url, "_blank", "noopener");
    else location.assign(url);
  }

  function renderRow(r, upstreamLicence) {
    const url = Hosts.repoUrl({ web: location.origin }, r.fork.full_name);
    const name = el("a", { class: "name", href: url || "#" });
    name.textContent = r.fork.full_name;
    const head = el("div", { class: "head" }, name, r.unique ? badge(r.scan.verdict) : el("span", { class: "badge copy" }, "Untouched copy"));
    if (Core.licenceNote(r.fork.licence, upstreamLicence).differs) head.append(el("span", { class: "badge check" }, "Licence differs"));
    const row = el("div", { class: "row", title: `Open ${r.fork.full_name}` }, head, el("div", { class: "muted" }, Core.facts(r, Date.now(), upstreamLicence).join(" · ")));
    if (r.unique) {
      const list = el("ul");
      r.cmp.titles.slice(0, 3).forEach((x) => list.append(el("li", {}, x)));
      row.append(list);
      const flags = r.scan.findings.filter((f) => f[0] !== "LOW").slice(0, 8);
      if (flags.length || Object.keys(r.scan.domains).length) {
        const d = el("details", {}, el("summary", {}, `Scan: ${r.scan.counts.HIGH} serious, ${r.scan.counts.MEDIUM} to check, ${r.scan.counts.LOW} minor`));
        const ul = el("ul");
        flags.forEach(([sev, label, file, line]) => ul.append(el("li", {}, `${sev}: ${label} in ${file}${line ? ":" + line : ""}`)));
        Object.keys(r.scan.domains).slice(0, 5).forEach((dom) => ul.append(el("li", {}, `New web address: ${dom}`)));
        d.append(ul);
        row.append(d);
      }
    }
    row.addEventListener("click", (e) => openFork(e, url));
    row.addEventListener("auxclick", (e) => { if (e.button === 1) openFork(e, url); });
    return row;
  }

  function setStatus(text, isError = false, action = null) {
    dom.status.className = isError ? "status err" : "status";
    dom.status.replaceChildren(text);
    if (action) dom.status.append(" ", action);
  }

  function render() {
    if (!current) return;
    const c = current.counts;
    const vis = Core.visibleRows(current.rows, ui.showUntouched);
    dom.rows.replaceChildren(...vis.map((r) => renderRow(r, c && c.upstreamLicence)));
    const copies = c ? c.untouched + c.neverPushed : 0;
    dom.untouchedText.textContent = `Show untouched copies (${copies})`;
    dom.untouched.checked = ui.showUntouched;
    dom.chip.textContent = c ? `${c.unique} with changes${current.done ? "" : ", checking"}` : "";
    dom.count.textContent = c && c.unique ? String(Math.min(c.unique, 99)) : "";
    dom.count.hidden = !(c && c.unique);
    if (!c) return setStatus(current.message || "Loading forks...", !!current.isError);
    let text = Core.summary({ ...c, showUntouched: ui.showUntouched });
    if (!current.done) text = `Still checking. ${text}`;
    if (current.done && c.oldest > 60000) text += ` Remembered from about ${Math.round(c.oldest / 60000)} minutes ago; Refresh asks GitHub again.`;
    if (current.message && current.isError) text += ` ${current.message}`;
    setStatus(text, !!current.isError && !c.unique);
  }

  function showPaused(reason) {
    current = null;
    dom.rows.replaceChildren();
    dom.chip.textContent = "";
    if (reason === "token") {
      const b = el("button", { class: "btn", type: "button" }, "Open settings");
      b.addEventListener("click", () => send({ type: "open-options" }));
      return setStatus(`${location.host} needs a token before fork-scout can read it.`, false, b);
    }
    const r = cfg.rate;
    const mins = r && r.reset ? Math.max(1, Math.ceil((r.reset - Date.now()) / 60000)) : null;
    const b = el("button", { class: "btn", type: "button" }, "Scan now");
    b.addEventListener("click", () => ensureScan({ explicit: true }));
    setStatus(`Paused to save GitHub requests: ${r ? r.remaining : "few"} left this hour${mins ? `, refilled in about ${mins} minutes` : ""}.`, false, b);
  }

  /** Scans the current repo if the panel is open and it has not been scanned on this page yet (or Refresh was asked). */
  async function ensureScan({ explicit = false, refresh = false } = {}) {
    if (!target || ui.state !== "open") return;
    const have = results.get(target.key);
    if (have && !refresh) { current = have; return render(); }
    if (current && current.key === target.key && !current.done && !refresh) return; // already scanning it
    const fresh = await send({ type: "panel-config", repo: `${target.owner}/${target.repo}` });
    if (fresh.ok) cfg = fresh;
    const d = Core.scanDecision({ explicit, needsToken: cfg.needsToken, hasToken: cfg.hasToken, rate: cfg.rate, cachedFresh: !!(fresh.ok && fresh.cachedFresh) });
    if (!d.scan) return showPaused(d.reason);
    const seq = ++scanSeq;
    const t = target;
    current = { key: t.key, rows: [], counts: null, done: false };
    const mine = current;
    render();
    try {
      await Core.loadForks({
        site: null, owner: t.owner, repo: t.repo, R, refresh,
        limit: cfg.hasToken ? Core.LIMIT_WITH_TOKEN : Core.LIMIT_NO_TOKEN,
        onRows: (rows, counts) => { mine.rows = rows; mine.counts = counts; if (seq === scanSeq) render(); },
        onStatus: (text, isError) => { mine.message = text; mine.isError = !!isError; if (seq === scanSeq) render(); },
      });
    } catch (e) {
      mine.message = "Something went wrong reading GitHub.";
      mine.isError = true;
    }
    mine.done = true;
    if (mine.counts) results.set(t.key, mine);
    if (seq === scanSeq) render();
  }

  function applyState() {
    dom.host.hidden = !target;
    dom.launcher.hidden = ui.state !== "minimized";
    dom.panel.hidden = ui.state === "minimized";
    dom.panel.classList.toggle("rolled", ui.state === "rolled");
    dom.body.hidden = ui.state === "rolled";
    const rolled = ui.state === "rolled";
    dom.roll.replaceChildren(svg(rolled ? CHEVRON_DOWN : CHEVRON_UP, 16));
    dom.roll.setAttribute("aria-label", rolled ? "Roll down: show the fork list again" : "Roll up: keep only the title bar");
    dom.roll.title = dom.roll.getAttribute("aria-label");
    dom.roll.setAttribute("aria-expanded", String(!rolled));
  }

  function setState(state, { explicit = true } = {}) {
    ui.state = state;
    applyState();
    send({ type: "ui-set", state });
    if (state === "open") ensureScan({ explicit });
    if (state === "minimized") dom.launcher.focus();
  }

  function mount() {
    const host = el("div", { id: "fork-scout-host", "data-theme": theme() });
    const root = host.attachShadow({ mode: "open" });
    const style = el("style");
    style.textContent = CSS;
    const count = el("span", { class: "count" });
    count.hidden = true;
    const launcher = el("button", { class: "launcher", type: "button" }, svg(ICON, 48), count);
    const title = el("span", { class: "title" });
    const chip = el("span", { class: "chip" });
    const roll = el("button", { class: "ctl roll", type: "button" });
    const min = el("button", { class: "ctl min", type: "button", "aria-label": "Minimize to a small icon", title: "Minimize to a small icon" }, svg(MINIMIZE, 16));
    const bar = el("div", { class: "bar" }, svg(ICON, 20), title, chip, el("span", { class: "grow" }), roll, min);
    const untouched = el("input", { type: "checkbox" });
    const untouchedText = el("span", {}, "Show untouched copies");
    const refresh = el("button", { class: "btn", type: "button", title: "Ask GitHub again instead of using remembered answers" }, "Refresh");
    const full = el("button", { class: "btn", type: "button", title: "Full results, with AI review and forking" }, "Full results");
    const search = el("button", { class: "btn", type: "button", title: "Search these forks, or all of GitHub, by name, README, topic and more" }, "Search");
    const status = el("div", { class: "status" });
    const rows = el("div");
    const body = el("div", { class: "body" },
      el("div", { class: "tools" }, el("label", {}, untouched, untouchedText), el("span", { class: "grow" }), refresh, search, full),
      status, rows,
      el("div", { class: "note" }, "Pattern scan only, no AI review. A clean result means no red flags found, not that a fork is safe. Nothing from a fork is run. Click a fork to open it (Cmd or Ctrl click for a new tab)."));
    const panel = el("section", { class: "panel", role: "region", "aria-label": "fork-scout" }, bar, body);
    root.append(style, launcher, panel);

    launcher.addEventListener("click", () => setState("open"));
    roll.addEventListener("click", () => setState(ui.state === "rolled" ? "open" : "rolled"));
    min.addEventListener("click", () => setState("minimized"));
    title.addEventListener("dblclick", () => setState(ui.state === "rolled" ? "open" : "rolled"));
    untouched.addEventListener("change", () => {
      ui.showUntouched = untouched.checked;
      send({ type: "ui-set", showUntouched: ui.showUntouched });
      render();
    });
    refresh.addEventListener("click", () => ensureScan({ explicit: true, refresh: true }));
    full.addEventListener("click", () => target && send({ type: "open-results", repo: `${target.owner}/${target.repo}` }));
    search.addEventListener("click", () => target && send({ type: "open-search", repo: `${target.owner}/${target.repo}` }));
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => host.setAttribute("data-theme", theme()));

    document.documentElement.append(host);
    dom = { host, launcher, count, panel, title, chip, roll, body, untouched, untouchedText, status, rows };
  }

  async function init() {
    const [rulesRes, cfgRes, uiRes] = await Promise.all([send({ type: "rules" }), send({ type: "panel-config" }), send({ type: "ui-get" })]);
    if (!rulesRes.ok || !cfgRes.ok) return false;
    R = Scan.prepare(rulesRes.rules);
    cfg = cfgRes;
    ui.showUntouched = !!uiRes.showUntouched;
    ui.state = Core.initialPanelState(cfg.autoOpen, uiRes.state);
    mount();
    return true;
  }

  /** GitHub swaps pages without reloading, so watch for the repository changing. */
  async function tick() {
    if (busy) return;
    const t = repoOnThisPage();
    const key = t ? t.key : null;
    if (key === lastKey) return;
    busy = true;
    try {
      lastKey = key; // set first, so a failed start is not retried on every tick (the next repo tries again)
      if (t && !dom && !(await init())) return;
      target = t;
      if (!dom) return;
      if (dom.host.isConnected === false) document.documentElement.append(dom.host);
      dom.host.setAttribute("data-theme", theme());
      current = null;
      dom.rows.replaceChildren();
      dom.count.hidden = true;
      dom.chip.textContent = "";
      setStatus("");
      if (t) {
        dom.title.textContent = `Forks of ${t.owner}/${t.repo}`;
        dom.launcher.title = `fork-scout: forks of ${t.owner}/${t.repo}`;
        dom.launcher.setAttribute("aria-label", `Open fork-scout: forks of ${t.owner}/${t.repo}`);
      }
      applyState();
      if (t && ui.state === "open") ensureScan({ explicit: false });
    } finally {
      busy = false;
    }
  }

  tick();
  const timer = setInterval(() => {
    if (!chrome.runtime || !chrome.runtime.id) return clearInterval(timer); // the extension was reloaded or removed
    tick();
  }, 800);
})();
