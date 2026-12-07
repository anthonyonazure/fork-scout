/* Settings: the sites fork-scout works on (each with its own tokens and switches), and the optional AI key. */
const Hosts = self.ForkScoutHosts;
const Policy = self.ForkScoutPolicy;
const $ = (id) => document.getElementById(id);
let sites = [];
let tokens = {};

const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) (k === "class" ? (n.className = v) : n.setAttribute(k, v));
  for (const k of kids) if (k != null) n.append(k);
  return n;
};
const say = (node, text, kind = "") => { node.textContent = text; node.className = `msg ${kind}`; };

function siteCard(site) {
  const enterprise = site.id !== Hosts.GITHUB_ID;
  const t = tokens[site.id] || {};
  const read = el("input", { type: "password", autocomplete: "off", "data-k": "read", placeholder: enterprise ? "required for this site" : "github_pat_..." });
  read.value = t.read || "";
  const write = el("input", { type: "password", autocomplete: "off", "data-k": "write", placeholder: "only if you want the Fork button" });
  write.value = t.write || "";
  const sync = el("input", { type: "password", autocomplete: "off", "data-k": "sync", placeholder: "only if you want to keep your forks up to date" });
  sync.value = t.sync || "";
  const auto = el("input", { type: "checkbox", "data-k": "autoOpen" });
  auto.checked = site.autoOpen;
  const ai = el("input", { type: "checkbox", "data-k": "aiAllowed" });
  ai.checked = site.aiAllowed;
  const box = el("div", { class: "box site", "data-site": site.id },
    el("div", { class: "top" }, el("h3", {}, site.id), null),
    el("div", { class: "help" }, `API address: ${site.api}`),
    el("label", {}, enterprise ? "Token for reading (required)" : "Token for reading (optional)", read),
    el("div", { class: "help" }, enterprise
      ? "This site refuses requests without a token. Use one that can only read repositories (a fine-grained token with read-only Contents and Metadata, or a classic token with the repo scope if your site has no fine-grained tokens)."
      : "Without a token GitHub allows about 60 requests an hour, enough for a few repos. A token raises that to 5,000. Use a fine-grained token with read-only access to public repositories. Never use a token that can write here."),
    el("label", {}, "Token for forking (optional)", write),
    el("div", { class: "help" }, "Lets the full results page create a fork in your account on this site, after a confirmation screen each time. Keep it separate from the reading token."),
    el("label", {}, "Token for keeping your forks up to date (optional)", sync),
    el("div", { class: "help" }, "Lets the \"Keep forks up to date\" page add its small sync workflow to a fork of yours, start it, turn on its daily check, and open the pull request it prepares, each after a confirmation screen. Use a fine-grained token limited to the forks you choose, with read and write access to Contents, Workflows, Actions, Variables and Pull requests (a classic token needs the repo and workflow scopes). It is only ever sent to this site."),
    el("label", { class: "check" }, auto, el("span", {}, "Open the fork panel by itself on every repository page on this site")),
    el("div", { class: "help" }, "It scans only while the panel is open and the repository changes, remembers answers for 10 minutes, and pauses itself when the hourly allowance runs low. Rolling the panel up or minimizing it is remembered for this site."),
    el("label", { class: "check" }, ai, el("span", {}, "Allow AI review of code from this site")));
  if (enterprise) {
    box.append(el("div", { class: "warn" }, "AI review sends the fork's changed code to Anthropic. Code on a company site may not be allowed to leave it. Check your company's policy before turning this on."));
    const perm = el("div", { class: "help" }, "Checking browser permission...");
    const grant = el("button", { class: "secondary", type: "button" }, "Grant permission");
    grant.hidden = true;
    grant.addEventListener("click", () => {
      chrome.permissions.request({ origins: Hosts.permissionOrigins(site) }).then((ok) => {
        if (ok) chrome.runtime.sendMessage({ type: "settings-changed" });
        checkPermission(site, perm, grant);
      });
    });
    const remove = el("button", { class: "danger", type: "button" }, "Remove site");
    let armed = null;
    remove.addEventListener("click", async () => {
      if (!armed) {
        remove.textContent = "Click again to remove (deletes its tokens)";
        armed = setTimeout(() => { armed = null; remove.textContent = "Remove site"; }, 4000);
        return;
      }
      clearTimeout(armed);
      sites = sites.filter((s) => s.id !== site.id);
      delete tokens[site.id];
      await chrome.storage.local.set({ sites, tokens });
      await chrome.permissions.remove({ origins: Hosts.permissionOrigins(site) }).catch(() => false);
      await chrome.storage.local.remove(`ui:${site.id}`);
      await chrome.runtime.sendMessage({ type: "settings-changed" });
      draw();
    });
    box.firstChild.replaceChild(remove, box.firstChild.lastChild);
    box.append(perm, grant);
    checkPermission(site, perm, grant);
  }
  return box;
}

async function checkPermission(site, perm, grant) {
  const ok = await chrome.permissions.contains({ origins: Hosts.permissionOrigins(site) });
  perm.textContent = ok ? "Browser permission: granted. The panel appears on this site's repository pages." : "Browser permission: missing, so the panel cannot appear on this site yet.";
  grant.hidden = ok;
}

function draw() {
  $("sites").replaceChildren(...sites.map(siteCard));
}

/** Reads every site card back into the stored shapes. */
function collect() {
  for (const box of document.querySelectorAll(".site")) {
    const id = box.getAttribute("data-site");
    const site = sites.find((s) => s.id === id);
    if (!site) continue;
    const get = (k) => box.querySelector(`[data-k="${k}"]`);
    site.autoOpen = get("autoOpen").checked;
    site.aiAllowed = get("aiAllowed").checked;
    const read = get("read").value.trim();
    const write = get("write").value.trim();
    const sync = get("sync").value.trim();
    if (read || write || sync) tokens[id] = { read, write, sync }; else delete tokens[id];
  }
}

for (const m of Policy.MODELS) $("model").append(Object.assign(document.createElement("option"), { value: m.id, textContent: m.label }));

// Typing a site address fills in its usual API address, until the user edits that field themselves.
let apiTouched = false;
$("newApi").addEventListener("input", () => { apiTouched = !!$("newApi").value.trim(); });
$("newHost").addEventListener("input", () => {
  if (apiTouched) return;
  const host = Hosts.cleanHost($("newHost").value);
  $("newApi").value = host && host !== Hosts.GITHUB_ID ? Hosts.defaultApi(host) : "";
});

$("add").addEventListener("click", () => {
  const made = Hosts.makeSite($("newHost").value, $("newApi").value);
  if (!made.ok) return say($("addMsg"), made.error, "err");
  if (sites.some((s) => s.id === made.site.id)) return say($("addMsg"), `${made.site.id} is already in the list.`, "err");
  // The browser only shows its permission prompt for a request made straight from the click, so ask before anything else.
  chrome.permissions.request({ origins: Hosts.permissionOrigins(made.site) }).then(async (granted) => {
    if (!granted) return say($("addMsg"), "The browser permission was not given, so the site was not added.", "err");
    collect();
    sites.push(made.site);
    await chrome.storage.local.set({ sites, tokens });
    await chrome.runtime.sendMessage({ type: "settings-changed" });
    $("newHost").value = "";
    $("newApi").value = "";
    apiTouched = false;
    draw();
    say($("addMsg"), `Added ${made.site.id}. Paste a reading token for it below, then press Save.`, "ok");
  }, () => say($("addMsg"), "The browser refused the permission request.", "err"));
});

$("save").addEventListener("click", async () => {
  collect();
  const key = $("aikey").value.trim();
  await chrome.storage.local.set({ sites, tokens, aiModel: $("model").value });
  if (key) await chrome.storage.local.set({ anthropicKey: key }); else await chrome.storage.local.remove("anthropicKey");
  // Version 0.2 kept github.com's tokens under these two names. Keep them equal, so going back to 0.2 still works
  // and a token removed here is removed there too.
  const gh = tokens[Hosts.GITHUB_ID] || {};
  for (const [legacy, value] of [["githubToken", gh.read], ["githubWriteToken", gh.write]]) {
    if (value) await chrome.storage.local.set({ [legacy]: value }); else await chrome.storage.local.remove(legacy);
  }
  await chrome.runtime.sendMessage({ type: "settings-changed" });
  say($("saved"), "Saved", "ok");
  setTimeout(() => say($("saved"), ""), 1500);
});

chrome.storage.local.get(["sites", "tokens", "anthropicKey", "aiModel", "githubToken", "githubWriteToken"]).then((s) => {
  sites = Hosts.normalizeSites(s.sites);
  tokens = s.tokens && typeof s.tokens === "object" ? s.tokens : {};
  if (!tokens[Hosts.GITHUB_ID] && (s.githubToken || s.githubWriteToken)) tokens[Hosts.GITHUB_ID] = { read: s.githubToken || "", write: s.githubWriteToken || "" }; // before the first migration ran
  if (s.anthropicKey) $("aikey").value = s.anthropicKey;
  $("model").value = Policy.modelOrDefault(s.aiModel);
  draw();
});
