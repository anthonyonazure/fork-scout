/* The deeper security scan (browser part): looks at a whole repository, not just what a fork changed.
 * Pure functions only. The page fetches the file list and a budgeted set of files through the background worker;
 * these functions decide what to read, analyse what was read, and summarise.
 *
 * How it differs from the fork scan: the fork scan reads only the lines a fork added, compared with the original.
 * This reads the repository as it is now: its file list (binaries, key files, minified code), its install and build
 * scripts, its GitHub Actions workflows in full, its dependency lock files (checked against the OSV database of known
 * vulnerabilities, and for lookalike names), and the project's OpenSSF Scorecard rating. Nothing is ever run. */
(function (root) {
  const Scan = root.ForkScoutScan;
  const SEV = { HIGH: 3, MEDIUM: 2, LOW: 1 };
  const SECTIONS = {
    install: "Install and build scripts", workflows: "GitHub Actions workflows", binaries: "Binaries and compiled files",
    secrets: "Secrets and key files", disguised: "Minified or disguised code", dependencies: "Dependencies",
    practices: "Security practices (OpenSSF Scorecard)", code: "Risky lines in the files read",
  };
  const LOCKFILES = { "package-lock.json": "npm", "npm-shrinkwrap.json": "npm", "yarn.lock": "npm", "pnpm-lock.yaml": "npm",
    "requirements.txt": "PyPI", "Pipfile.lock": "PyPI", "poetry.lock": "PyPI", "Cargo.lock": "crates.io", "go.sum": "Go",
    "Gemfile.lock": "RubyGems", "composer.lock": "Packagist" };
  const INSTALL_FILES = new Set(["package.json", "setup.py", "setup.cfg", "pyproject.toml", "build.rs", "binding.gyp", "Makefile", "makefile",
    "GNUmakefile", "CMakeLists.txt", "composer.json", "Rakefile", "install.sh", "install.ps1", "preinstall.js", "postinstall.js"]);
  const VENDOR_RE = /(^|\/)(node_modules|vendor|vendors|dist|build|out|third_party|third-party|public|static|assets|docs?|examples?|samples?|tests?|__tests__|spec|fixtures?|testdata)\//i;
  const PRIVATE_KEY_FILE = /(^|\/)(id_(rsa|dsa|ecdsa|ed25519)|[^/]*\.(pem|p12|pfx|key|keystore|jks|kdbx|ppk))$/i;
  const SECRET_FILE = /(^|\/)(\.env(\.[\w-]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.json)?|service[-_]?account[^/]*\.json|secrets?\.(json|ya?ml|toml))$/i;
  const SAFE_SECRET_FILE = /\.(example|sample|template|dist|defaults?)$|example|sample|template/i;
  const MAX_FILE = 500000;
  const LOCK_MAX = 4000000; // lock files are long plain lists; big ones are normal
  const OFFICIAL_ACTIONS = /^(actions|github)\//;

  const base = (p) => p.split("/").pop();
  const ext = (p) => (base(p).includes(".") ? `.${base(p).split(".").pop().toLowerCase()}` : "");
  const depth = (p) => p.split("/").length - 1;
  const f = (sev, section, label, file, line, why, link) => ({ sev, section, label, file: file || "", line: line || 0, why, link: link || "" });

  /**
   * Looks at the file list and picks what to read, most telling first, within `max` files.
   * Also returns what the file list alone shows: binaries, key files and minified files.
   */
  function plan(tree, R, { max = 30 } = {}) {
    const blobs = (tree && Array.isArray(tree.tree) ? tree.tree : []).filter((e) => e && e.type === "blob" && typeof e.path === "string");
    const findings = [];
    const pick = [];
    const tooBig = [];
    const add = (e, kind, prio) => {
      if ((e.size || 0) <= (kind === "lockfile" ? LOCK_MAX : MAX_FILE)) pick.push({ path: e.path, sha: e.sha, size: e.size || 0, kind, prio });
      else if (kind !== "large") tooBig.push(e.path); // said in the summary, never skipped silently
    };
    for (const e of blobs) {
      const p = e.path;
      const name = base(p);
      const vendored = VENDOR_RE.test(p);
      if (R.binaryExt.has(ext(p))) {
        findings.push(f(vendored ? "LOW" : "MEDIUM", "binaries", "compiled file", p, 0,
          vendored ? "a compiled file in a test, vendor or build folder; check it is what the project says" : "a compiled file that nobody can read as code; check where it came from and whether it is needed"));
      }
      if (PRIVATE_KEY_FILE.test(p) && !/\.pub$/i.test(p)) findings.push(f(/fixtures?|test/i.test(p) ? "MEDIUM" : "HIGH", "secrets", "key file in the repository", p, 0, "a file named like a private key or certificate store; keys should never be committed"));
      else if (SECRET_FILE.test(p) && !SAFE_SECRET_FILE.test(name)) add(e, "secretfile", 0); // read it: many such files hold only settings
      if (/\.min\.(js|mjs|cjs)$/i.test(name) && !vendored) findings.push(f("LOW", "disguised", "minified file in the source", p, 0, "minified code cannot be reviewed; projects usually keep it in build folders"));

      if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(p)) add(e, "workflow", 0);
      else if (/^\.github\/actions\/.+\/action\.ya?ml$/i.test(p) || (depth(p) === 0 && /^action\.ya?ml$/i.test(name))) add(e, "action", 1);
      else if ((INSTALL_FILES.has(name) || /\.gemspec$/i.test(name)) && depth(p) <= 2 && !vendored) add(e, "install", 1);
      else if (Object.hasOwn(LOCKFILES, name) && depth(p) <= 2 && !vendored) add(e, "lockfile", 2);
      else if (/\.(sh|bash|ps1|bat|cmd)$/i.test(name) && depth(p) <= 1 && !vendored) add(e, "script", 3);
      else if (/\.(js|mjs|cjs|ts|py|rb|php)$/i.test(name) && !vendored && !/\.min\./i.test(name) && e.size > 20000) add(e, "large", 4);
    }
    // Most telling first; among large source files, the largest first (that is where packed code hides).
    pick.sort((a, b) => a.prio - b.prio || (a.kind === "large" ? b.size - a.size : a.path.localeCompare(b.path)));
    const large = pick.filter((x) => x.kind === "large").slice(0, 6);
    const ordered = [...pick.filter((x) => x.kind !== "large"), ...large];
    return {
      read: ordered.slice(0, max), notRead: Math.max(0, ordered.length - max), files: blobs.length, truncated: !!(tree && tree.truncated),
      tooBig, findings,
    };
  }

  // ------------------------------------------------------------ analysing one file

  /** Whole-file pass of the shared scan rules (the same ones the fork scan uses on added lines). */
  function ruleFindings(R, path, text, section) {
    const lines = String(text).split("\n").slice(0, 8000);
    const res = Scan.scanLines(R, path, lines);
    const out = res.findings.slice(0, 15).map(([sev, label, file, line, why]) => f(sev, section, label, file, line, why));
    return { findings: out, domains: [...res.domains] };
  }

  /** Workflow checks a line-by-line pattern cannot make: what triggers it, what it checks out, where it runs, what it may write. */
  function workflowFindings(path, text) {
    const out = [];
    const lines = String(text).split("\n");
    const has = (re) => lines.findIndex((l) => re.test(l));
    const prt = has(/^\s*(-\s*)?pull_request_target\b|on:.*pull_request_target/);
    const head = has(/ref:\s*\$\{\{\s*(github\.event\.pull_request\.head\.(sha|ref)|github\.head_ref)/);
    if (prt >= 0 && head >= 0) out.push(f("HIGH", "workflows", "privileged workflow checks out strangers' code", path, head + 1,
      "pull_request_target runs with this repository's secrets and write access, and this workflow checks out the pull request's own code: a stranger's pull request could run with those rights"));
    const wr = has(/^\s*(-\s*)?workflow_run\b|on:.*workflow_run/);
    const dl = has(/uses:\s*actions\/download-artifact|github\.event\.workflow_run\.artifacts_url/);
    if (wr >= 0 && dl >= 0) out.push(f("MEDIUM", "workflows", "workflow trusts another run's files", path, dl + 1, "workflow_run downloads files made by another, possibly untrusted, run and uses them with this repository's rights"));
    const sh = has(/runs-on:.*self-hosted/);
    if (sh >= 0) out.push(f("MEDIUM", "workflows", "runs on the project's own machine", path, sh + 1, "self-hosted runners are the project's own computers; on a public project, workflows started by strangers can reach them"));
    const wa = has(/^\s*permissions:\s*write-all\b/);
    if (wa >= 0) out.push(f("MEDIUM", "workflows", "gives the workflow every write permission", path, wa + 1, "write-all lets any step change code, releases and settings"));
    else if (has(/^permissions:/) < 0) out.push(f("LOW", "workflows", "no permissions set", path, 0, "without a permissions block the workflow gets the repository's default, which can be write access to everything"));

    // Steps: a third-party action pinned to a tag (its author can move it), and secrets handed to third-party actions.
    let step = null;
    const steps = [];
    lines.forEach((l, i) => {
      const m = /^(\s*)-\s+\S/.exec(l);
      if (m) { step = { indent: m[1].length, start: i, lines: [l] }; steps.push(step); return; }
      if (step && (l.trim() === "" || /^(\s*)/.exec(l)[1].length > step.indent)) step.lines.push(l);
      else step = null;
    });
    for (const s of steps) {
      const usesLine = s.lines.find((l) => /^\s*(-\s+)?uses:\s*/.test(l));
      const m = usesLine && /uses:\s*['"]?([\w.-]+\/[\w./-]+)@([\w./-]+)/.exec(usesLine);
      if (!m) continue;
      const [, action, ref] = m;
      const third = !OFFICIAL_ACTIONS.test(action);
      const moving = /^(main|master|latest|v\d+)$/.test(ref); // the shared rules already flag these
      if (!/^[0-9a-f]{40}$/.test(ref) && !moving) {
        out.push(f(third ? "MEDIUM" : "LOW", "workflows", third ? "third-party action pinned to a tag" : "action pinned to a tag", path, s.start + 1,
          `${action}@${ref}: a tag can be moved by the action's author to point at different code; a full commit id cannot`));
      }
      if (third && s.lines.some((l) => /\$\{\{\s*secrets\.(?!GITHUB_TOKEN\b)/.test(l))) {
        out.push(f("MEDIUM", "workflows", "secret handed to a third-party action", path, s.start + 1, `${action} receives a secret; whoever controls that action can read it`));
      }
    }
    return out;
  }

  /** What runs when someone installs or builds the project. */
  function installFindings(path, text) {
    const out = [];
    const name = base(path);
    const t = String(text);
    if (name === "package.json") {
      let pkg = null;
      try { pkg = JSON.parse(t); } catch (e) { /* not valid JSON: the rule pass still reads it */ }
      const scripts = pkg && pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepublish"]) {
        if (typeof scripts[hook] === "string") {
          const cmd = scripts[hook].slice(0, 160);
          const network = /\b(curl|wget|fetch|https?:\/\/|node\s+-e|eval|base64)\b/i.test(cmd);
          out.push(f(network ? "HIGH" : "MEDIUM", "install", `${hook} script`, path, 0,
            `runs automatically when the package is installed${network ? ", and reaches the network or runs inline code" : ""}: ${cmd}`));
        }
      }
    } else if (name === "setup.py") {
      if (/cmdclass\s*=/.test(t)) out.push(f("MEDIUM", "install", "custom install command", path, 0, "setup.py replaces a standard install step with its own code, which runs during pip install"));
      const lines = t.split("\n");
      lines.forEach((l, i) => {
        if (/^(import |from |os\.system|subprocess|urllib|requests\.)/.test(l) && /(os\.system|subprocess|urlopen|requests\.(get|post)|socket)/.test(l)) {
          out.push(f("HIGH", "install", "runs commands or reaches the network at install", path, i + 1, "top-level code in setup.py runs on every install"));
        }
      });
    } else if (name === "pyproject.toml") {
      if (/^\s*backend-path\s*=/m.test(t)) out.push(f("MEDIUM", "install", "builds with its own in-tree backend", path, 0, "the project ships its own build backend, which runs when the package is built or installed"));
    } else if (name === "build.rs") {
      out.push(f("LOW", "install", "Rust build script", path, 0, "runs on the builder's machine whenever the crate is compiled"));
    } else if (name === "binding.gyp") {
      out.push(f("LOW", "install", "compiles native code at install", path, 0, "npm compiles this C or C++ code on the installer's machine"));
    } else if (name === "composer.json") {
      if (/"(post|pre)-(install|update)-cmd"\s*:/.test(t)) out.push(f("MEDIUM", "install", "Composer install hook", path, 0, "runs commands when the package is installed or updated"));
    } else if (/\.gemspec$/i.test(name)) {
      if (/\.extensions\s*=/.test(t)) out.push(f("LOW", "install", "native extension", path, 0, "compiles native code when the gem is installed"));
    }
    return out;
  }

  /** A file named like a credentials file: flagged only when it actually holds a token, password or key. */
  function secretFileFindings(path, text) {
    const lines = String(text).split("\n");
    const i = lines.findIndex((l) => /(_auth(Token)?|password|passwd|secret|token|api[_-]?key|private[_-]?key|client[_-]?secret)\s*[=:]\s*["']?[^\s"'#$<{][^\s"']{5,}/i.test(l)
      && !/(example|changeme|your[_-]|placeholder|xxxx)/i.test(l));
    if (i >= 0) return [f("HIGH", "secrets", "credentials committed to the repository", path, i + 1, "this file holds what looks like a real token, password or key (value not shown); anyone who can read the repository can use it")];
    if (/^\.env(\.|$)/.test(base(path))) return [f("LOW", "secrets", "environment file committed", path, 0, "an environment file is in the repository; it holds no obvious secret now, but such files often gain one later")];
    return [];
  }

  /** Signs of packed, minified or encoded code in a source file. */
  function disguisedFindings(path, text) {
    const out = [];
    const t = String(text).slice(0, MAX_FILE);
    if (/eval\(function\(p,a,c,k,e,[rd]\)/.test(t)) out.push(f("HIGH", "disguised", "packed code", path, 0, "packed JavaScript, a known way to hide what code does"));
    const lines = t.split("\n");
    const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
    if (longest > 5000 && !/\.min\./.test(path)) out.push(f("MEDIUM", "disguised", "very long line", path, lines.findIndex((l) => l.length === longest) + 1, `a single line of ${longest.toLocaleString()} characters: minified or generated code that cannot be reviewed`));
    const blob = /[A-Za-z0-9+/]{1000,}={0,2}/.exec(t);
    if (blob) out.push(f("MEDIUM", "disguised", "large encoded blob", path, t.slice(0, blob.index).split("\n").length, "a long run of encoded text, which can hide code or data"));
    const escapes = (t.match(/\\x[0-9a-fA-F]{2}/g) || []).length;
    if (escapes > 300) out.push(f("MEDIUM", "disguised", "heavily escaped text", path, 0, `${escapes} escaped characters, a common way to disguise strings`));
    if (/marshal\.loads|exec\(\s*compile\(/.test(t)) out.push(f("MEDIUM", "disguised", "runs code built at run time", path, 0, "loads or compiles code at run time instead of keeping it readable"));
    return out;
  }

  // ------------------------------------------------------------ dependencies

  const clean = (s) => String(s || "").trim().replace(/^["']|["']$/g, "");
  /** Exact dependency versions from a lock file (or a requirements.txt with == pins). */
  function dependencies(path, text) {
    const name = base(path);
    const eco = LOCKFILES[name];
    const out = [];
    const push = (n, v) => { n = clean(n); v = clean(v).replace(/^[v=]+/, ""); if (n && v && /^[\w@./:+~^-]+$/.test(n) && /^[\w.+~-]+$/.test(v)) out.push({ ecosystem: eco, name: n, version: v, file: path }); };
    const t = String(text);
    try {
      if (name === "package-lock.json" || name === "npm-shrinkwrap.json") {
        const j = JSON.parse(t);
        if (j.packages && typeof j.packages === "object") {
          for (const [k, v] of Object.entries(j.packages)) if (k && v && v.version) push(k.slice(k.lastIndexOf("node_modules/") + 13), v.version);
        } else {
          const walk = (deps) => { for (const [n, v] of Object.entries(deps || {})) { if (v && v.version) push(n, v.version); if (v && v.dependencies) walk(v.dependencies); } };
          walk(j.dependencies);
        }
      } else if (name === "yarn.lock") {
        let current = null;
        for (const l of t.split("\n")) {
          if (/^\S.*:\s*$/.test(l) && !l.startsWith("#") && !l.startsWith("__metadata")) {
            const spec = clean(l.replace(/:\s*$/, "").split(",")[0]);
            const at = spec.lastIndexOf("@");
            current = at > 0 ? spec.slice(0, at) : null;
          } else if (current && /^\s+version:?\s+/.test(l)) {
            push(current, l.replace(/^\s+version:?\s+/, ""));
            current = null;
          }
        }
      } else if (name === "pnpm-lock.yaml") {
        let inPackages = false;
        for (const l of t.split("\n")) {
          if (/^\S/.test(l)) inPackages = /^(packages|snapshots):/.test(l);
          const m = inPackages && /^ {2}['"]?\/?((?:@[^@/\s]+\/)?[^@/\s'"]+)[@/](\d[^:(\s'"]*)/.exec(l);
          if (m) push(m[1], m[2]);
        }
      } else if (name === "requirements.txt") {
        for (const l of t.split("\n")) {
          const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*==\s*([\w.+-]+)/.exec(l);
          if (m) push(m[1], m[3]);
        }
      } else if (name === "Pipfile.lock" || name === "composer.lock") {
        const j = JSON.parse(t);
        if (name === "Pipfile.lock") for (const sec of ["default", "develop"]) for (const [n, v] of Object.entries(j[sec] || {})) { if (v && typeof v.version === "string") push(n, v.version.replace(/^==/, "")); }
        else for (const p of [...(j.packages || []), ...(j["packages-dev"] || [])]) push(p.name, p.version);
      } else if (name === "poetry.lock" || name === "Cargo.lock") {
        let n = null;
        for (const l of t.split("\n")) {
          if (/^\[\[package\]\]/.test(l)) n = null;
          let m = /^name\s*=\s*"([^"]+)"/.exec(l);
          if (m) n = m[1];
          m = /^version\s*=\s*"([^"]+)"/.exec(l);
          if (m && n) { push(n, m[1]); n = null; }
        }
      } else if (name === "go.sum") {
        const seen = new Set();
        for (const l of t.split("\n")) {
          const m = /^(\S+)\s+(v[^\s/]+)(\/go\.mod)?\s/.exec(l);
          if (m && !seen.has(m[1] + m[2])) { seen.add(m[1] + m[2]); out.push({ ecosystem: "Go", name: m[1], version: m[2], file: path }); }
        }
      } else if (name === "Gemfile.lock") {
        let inSpecs = false;
        for (const l of t.split("\n")) {
          if (/^\S/.test(l)) inSpecs = false;
          if (/^ {2}specs:/.test(l)) { inSpecs = true; continue; }
          const m = inSpecs && /^ {4}([\w.-]+) \(([\w.]+)[^)]*\)\s*$/.exec(l);
          if (m) push(m[1], m[2]);
        }
      }
    } catch (e) { return out; }
    const seen = new Set();
    return out.filter((d) => { const k = `${d.ecosystem}|${d.name}|${d.version}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 3000);
  }

  /** Dependency names from manifests (no versions), for the lookalike check. */
  function declaredNames(path, text) {
    const name = base(path);
    const out = [];
    if (name === "package.json") {
      try {
        const j = JSON.parse(String(text));
        for (const sec of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) for (const n of Object.keys(j[sec] || {})) out.push({ ecosystem: "npm", name: n, file: path });
      } catch (e) { /* ignore */ }
    } else if (name === "requirements.txt") {
      for (const l of String(text).split("\n")) { const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(l); if (m && !l.trim().startsWith("-")) out.push({ ecosystem: "PyPI", name: m[1], file: path }); }
    }
    return out;
  }

  /** Damerau-Levenshtein distance, stopping early above 2. */
  function distance(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 3;
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
    return d[a.length][b.length];
  }

  const norm = (eco, n) => (eco === "PyPI" ? n.toLowerCase().replace(/[-_.]+/g, "-") : n.toLowerCase());
  /** Dependencies one letter away from a well-known package (and not well known themselves). */
  function lookalikes(deps, popular) {
    const lists = { npm: (popular && popular.npm) || [], PyPI: (popular && popular.pypi) || [] };
    const out = [];
    const seen = new Set();
    for (const d of deps) {
      const list = lists[d.ecosystem];
      if (!list) continue;
      const n = norm(d.ecosystem, d.name);
      if (seen.has(d.ecosystem + n)) continue;
      seen.add(d.ecosystem + n);
      const known = list.map((p) => norm(d.ecosystem, p));
      if (known.includes(n)) continue;
      const near = known.find((p) => p.length >= 5 && distance(n, p) === 1);
      if (near) out.push(f("MEDIUM", "dependencies", "lookalike package name", d.file, 0, `${d.name} is one letter away from the popular package ${near}; check it is the one meant (typosquatting is a known trick)`));
    }
    return out;
  }

  /** The body of one OSV batch query, and its answer read back as findings (details are fetched for the first few). */
  const osvQueries = (deps) => deps.slice(0, 1000).map((d) => ({ package: { name: d.name, ecosystem: d.ecosystem }, version: d.version }));
  function osvHits(deps, answer) {
    const results = answer && Array.isArray(answer.results) ? answer.results : [];
    const hits = [];
    results.forEach((r, i) => { const d = deps[i]; if (d && r && Array.isArray(r.vulns)) for (const v of r.vulns) if (v && typeof v.id === "string") hits.push({ dep: d, id: v.id.slice(0, 60) }); });
    return hits;
  }
  function vulnFinding(hit, detail) {
    const level = String((detail && detail.database_specific && detail.database_specific.severity) || "").toUpperCase();
    const sev = level === "CRITICAL" || level === "HIGH" ? "HIGH" : level === "LOW" ? "LOW" : "MEDIUM";
    const alias = detail && Array.isArray(detail.aliases) ? detail.aliases.find((a) => /^CVE-/.test(a)) : null;
    const summary = detail && detail.summary ? String(detail.summary).slice(0, 140) : "known vulnerability";
    return f(sev, "dependencies", "known vulnerability", hit.dep.file, 0,
      `${hit.dep.name} ${hit.dep.version} (${hit.dep.ecosystem}): ${summary}. ${hit.id}${alias ? `, ${alias}` : ""}${level ? `, rated ${level.toLowerCase()}` : ""}`,
      /^[A-Za-z0-9-]+$/.test(hit.id) ? `https://osv.dev/vulnerability/${hit.id}` : "");
  }

  /** OpenSSF Scorecard: the overall score, and findings for the checks that matter most here. */
  function scorecard(json) {
    if (!json || typeof json.score !== "number" || !Array.isArray(json.checks)) return null;
    const checks = json.checks.filter((c) => c && typeof c.name === "string").map((c) => ({ name: c.name.slice(0, 60), score: typeof c.score === "number" ? c.score : -1, reason: String(c.reason || "").slice(0, 200) }));
    const out = [];
    const by = Object.fromEntries(checks.map((c) => [c.name, c]));
    const flag = (n, test, sev, why) => { const c = by[n]; if (c && c.score >= 0 && test(c.score)) out.push(f(sev, "practices", `Scorecard: ${n} ${c.score}/10`, "", 0, `${why} (${c.reason})`, "https://scorecard.dev/")); };
    flag("Dangerous-Workflow", (s) => s < 10, "HIGH", "Scorecard found a dangerous GitHub Actions pattern");
    flag("Vulnerabilities", (s) => s < 10, "MEDIUM", "Scorecard knows of unfixed vulnerabilities");
    flag("Binary-Artifacts", (s) => s < 10, "LOW", "Scorecard found binaries in the repository");
    flag("Token-Permissions", (s) => s < 5, "LOW", "workflows ask for more permissions than they need");
    flag("Maintained", (s) => s === 0, "LOW", "the project shows little recent activity");
    if (json.score < 4) out.push(f("MEDIUM", "practices", `Scorecard: overall ${json.score}/10`, "", 0, "a low overall score for security practices", "https://scorecard.dev/"));
    return { score: json.score, date: String(json.date || "").slice(0, 10), checks, findings: out };
  }

  /** Counts and a verdict for a list of findings. */
  function summarize(findings) {
    const counts = { HIGH: 0, MEDIUM: 0, LOW: 0 };
    for (const x of findings) counts[x.sev]++;
    const verdict = counts.HIGH ? "Serious flags" : counts.MEDIUM ? "Check before using" : "No red flags found";
    return { counts, verdict };
  }

  /** Findings in a stable order: most serious first, then by section. */
  const sorted = (findings) => [...findings].sort((a, b) => SEV[b.sev] - SEV[a.sev] || Object.keys(SECTIONS).indexOf(a.section) - Object.keys(SECTIONS).indexOf(b.section) || a.file.localeCompare(b.file));

  const api = { SECTIONS, LOCKFILES, plan, ruleFindings, workflowFindings, installFindings, secretFileFindings, disguisedFindings, dependencies, declaredNames,
    distance, lookalikes, osvQueries, osvHits, vulnFinding, scorecard, summarize, sorted };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ForkScoutDeep = api;
})(typeof self !== "undefined" ? self : this);
