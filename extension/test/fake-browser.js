// A fake browser for running the real background.js under node: storage, messaging and a network stub.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const DIR = path.join(__dirname, "..");
const EXT_URL = "chrome-extension://fakeid/";

function storageArea(initial = {}) {
  const data = structuredClone(initial);
  const pick = (keys) => {
    if (keys == null) return structuredClone(data);
    const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
    const out = {};
    for (const k of list) if (Object.hasOwn(data, k)) out[k] = structuredClone(data[k]);
    return out;
  };
  return {
    data,
    get: async (keys) => pick(keys),
    set: async (obj) => { Object.assign(data, structuredClone(obj)); },
    remove: async (keys) => { for (const k of [].concat(keys)) delete data[k]; },
    setAccessLevel: async () => {},
  };
}

function response(status, body, headers = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { status, ok: status >= 200 && status < 300, headers: { get: (k) => h[k.toLowerCase()] ?? null }, json: async () => structuredClone(body) };
}

/** Loads background.js with fresh fake storage. `route(url, init)` answers network requests. */
function boot({ local = {}, route }) {
  const calls = [];
  let listener = null;
  const chrome = {
    runtime: { id: "fakeid", getURL: (p) => EXT_URL + p, onMessage: { addListener: (f) => (listener = f) },
      onInstalled: { addListener() {} }, onStartup: { addListener() {} }, openOptionsPage: async () => {} },
    storage: { local: storageArea(local), session: storageArea() },
    action: { onClicked: { addListener() {} }, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {}, setTitle: async () => {} },
    alarms: { get: async () => null, create: async () => {}, onAlarm: { addListener() {} } },
    notifications: { create() {}, clear() {}, onClicked: { addListener() {} } },
    permissions: { contains: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    scripting: { getRegisteredContentScripts: async () => [], unregisterContentScripts: async () => {}, registerContentScripts: async () => {} },
    tabs: { create: async () => {} },
  };
  const fetch = async (url, init = {}) => {
    if (url.startsWith(EXT_URL)) {
      const text = fs.readFileSync(path.join(DIR, url.slice(EXT_URL.length)), "utf8");
      return { status: 200, ok: true, headers: { get: () => null }, text: async () => text, json: async () => JSON.parse(text) };
    }
    calls.push({ url, init });
    return route(url, init);
  };
  const ctx = { chrome, fetch, console, URL, URLSearchParams, crypto: globalThis.crypto, structuredClone, setTimeout, clearTimeout, atob, btoa, TextDecoder, TextEncoder };
  ctx.self = ctx;
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(fs.readFileSync(path.join(DIR, f), "utf8"), ctx, { filename: f }); };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(DIR, "background.js"), "utf8"), ctx, { filename: "background.js" });
  const call = (msg, sender) => new Promise((resolve) => {
    const async = listener(msg, { id: "fakeid", ...sender }, resolve);
    if (async === false) resolve(undefined);
  });
  return { call, calls, chrome, ctx };
}


module.exports = { boot, response, storageArea, EXT_URL, DIR };
