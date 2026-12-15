# fork-scout browser extension (version 0.6.0)

Shows the forks of a GitHub repository worth copying, right on the repository's page, with a safety scan of what each fork changed. Works on github.com and on GitHub Enterprise sites you add. Runs in Microsoft Edge and Google Chrome (and other Chromium browsers).

## Load it

**Edge:** open `edge://extensions`, turn on **Developer mode** (left side), choose **Load unpacked** and pick this `extension` folder. After pulling a newer version, press **Reload** on the fork-scout card.

**Chrome or Brave:** the same at `chrome://extensions` or `brave://extensions`.

## What you get

- **The panel.** A small floating icon on every repository page (code, issues, pull requests). Click it for the fork list. The title bar has a **roll-up** button (keep only the title bar) and a **minimize** button (back to the icon). Your choice is remembered for each site.
- **Open by itself (optional, per site).** Turn on "Open the fork panel by itself" in Settings and the panel opens on every repository page of that site. It scans only while open and when the repository changes, remembers GitHub's answers for 10 minutes (and asks "has this changed?" after that, which is cheap), and pauses itself when the hourly allowance runs low.
- **A better fork list.** For each fork: commits ahead of and behind the original, the date of its last commit, stars, whether it has commits of its own, and its licence (flagged when it differs from the original's). Forks with no commits of their own are untouched copies and are hidden by default; one switch shows them.
- **Click a fork to open it.** Same tab; Cmd or Ctrl click (or the middle button) for a new tab.
- **Full results page** (toolbar button, or "Full results" in the panel): AI review, forking, spreadsheet (CSV) and Markdown exports, saved scans you can rerun, and release alerts.
- **Pattern search.** A plain-language form that builds a search across repositories and forks: name, description, README text, topics, language, stars, last updated and file contents. Choose "has all of these words", "starts with", "whole word" and so on, and the pattern is made for you (or write your own regular expression). It shows the GitHub query it will run, explains what is checked afterwards, tests patterns on sample text with the matches marked, and saves searches.
- **Release alerts.** Watch a repository; when the original project behind it (for a fork, the project it was forked from) publishes a new release, the toolbar icon shows a count, and optionally a notification. Checked every 6 hours with one small request per project.

## Combine forks (0.6.0)

Tick forks on the results page and press **Combine selected**. The **Combine forks** page copies their changes onto one new branch of your own fork of the original, `fork-scout/combine-<id>`, starting from the original's newest code:

- Each fork is taken **whole**, or as **only the commits you choose** (merge commits cannot be chosen; their changes come through the others).
- A whole fork that clashes is left out entirely; with chosen commits only the clashing commit is left out. Authors are kept, and `FORK-SCOUT-PROVENANCE.md` records every copied commit, its author, its fork's licence and the scan result.
- **Licence check** against the original's licence: permissive licences fit anywhere; GPL-family code into a permissive project, Apache 2.0 into GPL 2.0, and forks with no licence are blocked unless you tick that you have checked and accept it; an original with no licence cannot be combined into at all. Guidance, not legal advice.
- Before anything starts, the background worker re-reads every pick: it must be a fork of the original, must not have moved since the page showed it (each pick is pinned to that commit), and the exact code to be copied must pass the scan (serious flags block; items to check need a tick). Chosen commits are scanned one by one, because a commit on its own can contain lines the fork later removed.
- The copying runs in a short workflow in your fork (`workflows/fork-scout-combine.yml` with `workflows/combine.sh`), shown in full before it is added, started only by fork-scout, and using only GitHub's built-in token: the branches it pushes do not start your other workflows, so copied code is not run by your checks.
- There is deliberately no "open the pull request" button: a pull request opened with your account would run your repository's own checks, with its secrets, on the copied commits. The page links to GitHub so you can open it after reviewing the branch.
- **Fork the original** creates your fork first if you have none (with your forking token, which must belong to the same account as your token for keeping forks up to date).
- Combining into an Enterprise site is not offered: bringing outside code into a company site raises licence and company policy questions that come first.

## Deep scan (0.5.0)

The **Deep scan** page (a button on the results page, and on each fork's card) looks at a whole repository as it is now, not just what a fork changed:

- **The list of files**: compiled files, files named like private keys, credentials files (read, and flagged only when they hold something that looks real), and minified code in source folders.
- **Install and build scripts**: npm `preinstall`, `install`, `postinstall` and `prepare`, `setup.py` hooks and top-level commands, in-tree Python build backends, Rust `build.rs`, native addons, Composer hooks, read in full through the shared scan rules.
- **GitHub Actions workflows**, read in full: privileged `pull_request_target` workflows that check out a pull request's code, trusting another run's files, self-hosted runners, `write-all`, missing permissions, actions pinned to a tag instead of a commit, and secrets handed to third-party actions, on top of the shared rules.
- **Minified or disguised code** in the largest source files: packed code, very long lines, large encoded blobs, heavy escaping.
- **Dependencies**: exact versions from npm, Yarn, pnpm, pip, Pipenv, Poetry, Cargo, Go, Bundler and Composer lock files, checked against **OSV** for known vulnerabilities (with severity); directly chosen dependencies checked for **lookalike names** of popular packages.
- **OpenSSF Scorecard**: the project's security practice rating, with the checks that matter most here.

It reads the file list plus up to 12 files without a token (40 with one), and says which important files were too big or not read. OSV and Scorecard are the only outside services; the page says what each receives (dependency names and versions; the repository name). They are never asked for Enterprise sites, and for private repositories only when you tick a box for that scan. Results download as a report or a spreadsheet. Not covered here: secrets in older history, every file's contents, and what binaries contain, which need a copy of the whole repository.

## Keep forks up to date (0.4.0)

The **Keep forks up to date** page (a button on the results page, or "Keep up to date" next to a watched fork) brings the original project's newest release into one of your forks while keeping your own changes.

- It shows the original's newest release, how many commits of your own your branch has and how far behind the release it is, and a pattern scan of what the release changed since your fork's starting point.
- A browser extension cannot run git, so a short GitHub Actions workflow in your fork does the work (`workflows/fork-scout-sync.yml` with `workflows/sync.sh` inside it). **Set up** adds that one file to your fork's default branch, after showing it in full.
- **Check for clashes** runs it without pushing anything. **Update now** brings the release in on a new branch, `fork-scout/sync-<release>`, and opens a pull request into your branch. Your branch never changes until you merge that pull request. **Merge** mode (the default) merges the release in, like a normal "merge upstream", keeping history intact; **replay** re-applies your commits on top of the release on the new branch.
- On a clash nothing changes; the page lists the files that clash and the run is marked failed on GitHub so you are notified.
- New repositories do not let workflows open pull requests. Then the workflow leaves the branch ready and the page offers **Open the pull request**, which opens it with your token.
- A daily switch sets the repository variable `FORK_SCOUT_AUTO`; then the workflow checks once a day and opens a pull request when a new release is out. It never merges by itself.
- Every change (adding the file, starting a run, turning the workflow on, the daily switch, opening the pull request) is built by the background worker, shown in full with the exact request, stored, and sent unchanged after you confirm. It needs a separate per-site **token for keeping your forks up to date** (fine-grained: Contents, Workflows, Actions, Variables and Pull requests, read and write, on the forks you choose).
- Optional: a `FORK_SCOUT_TOKEN` secret in the fork lets the workflow push releases that change workflow files, and makes your own checks run on its pull requests (GitHub does not start them for pull requests opened by its built-in token).

## Sites and tokens

github.com is built in. To add a GitHub Enterprise site, type its address in Settings (for example `github.mycompany.com` or `mycompany.ghe.com`); the API address is filled in for you (`https://<site>/api/v3`). The browser asks for permission to read that site, which the panel needs to appear there. Each site keeps its own tokens, stored only in this browser and sent only to that site's API.

| Tier | Needs | You get |
| --- | --- | --- |
| Nothing set up (github.com) | Nothing | The panel, the scan, search. GitHub allows about 60 requests an hour without a token, so a scan looks at up to 12 forks |
| Reading token | A read-only token for the site (required on Enterprise sites, which refuse anonymous requests) | 5,000 requests an hour on github.com, up to 30 forks a scan, file contents search |
| AI review | Your own Anthropic API key, and AI review allowed for that site (on for github.com, **off by default for Enterprise sites**) | A plain-English summary and second opinion per fork. **Sends the fork's changed code to Anthropic; your key is billed.** Before anything is sent you see the exact text, model, size and destination |
| Forking | A separate token that can create forks on that site | A "Fork a copy" button, and "Fork the original" on the combine page, behind a confirmation screen every time |
| Keeping forks up to date | A third token, limited to your own forks (Contents, Workflows, Actions, Variables and Pull requests, read and write) | The Keep forks up to date and Combine forks pages: adding their workflow to your fork, starting it, and their daily switch, each confirmed first |

## Safety design

- **The scan is never optional.** A serious finding blocks forking whatever the AI says. Medium findings and AI "concerns" need you to tick an acceptance box. The AI can only make the outcome stricter.
- **Every write asks first, every time.** The writes are: forking (its confirmation names the site, your account there, the exact request, what it creates, the visibility, the licence, and the scan and AI results), and in your own fork only, adding the sync or combine workflow file, starting it, turning it on, setting the daily switch, and opening the pull request the sync workflow prepared. Each is shown in full with the exact request and sent unchanged after you confirm. All are listed as exact request shapes in `policy.js`.
- **The AI review shows what it sends.** The preview is built and stored by the background worker, and the send uses that stored request unchanged, so what you read is exactly what goes out. It is used once.
- **Tokens stay with their site.** A request from a GitHub page goes to the site that page is on, whatever it asks for. Only the extension's own pages may name a site, and only one from your list. API addresses must be on the site itself (or its `api.` sub-site), over https.
- **Least reach.** GitHub pages may ask only for a short list of read requests (`policy.js`); search and README reads are for the extension's own pages; forking, the AI call and anything using a write token are refused from GitHub pages. The page script never touches stored tokens.
- **Remembered answers stay in memory.** The answer cache uses session storage, which lives in memory and is cleared when the browser closes, so fork code is never written to disk by the cache.
- **Plain text only.** Names, commit titles, file names and AI text are inserted as text, never as HTML. Spreadsheet exports neutralise cells that look like formulas; Markdown exports escape markup.
- A clean result means "no red flags found", never "safe". Nothing from a fork is ever run, and forking installs nothing.

## Not in the extension

The private one-commit snapshot and the independent Claude Code reviewer stay in the skill. Still planned (see `docs/phase-2-plans.md`): the deep scan's heavy part (secrets in older history, every file, binary contents), and combining into an Enterprise site, which waits on licence and company policy questions.

## Notes for reviewers

- No build step and no third-party code. Each file is a plain script: `hosts.js` (sites), `policy.js` (allowed requests), `cache.js`, `core.js` (fork list), `scanlib.js` (scan rules), `review.js` (AI input and output), `searchlib.js`, `export.js`, `watch.js`, then the pages and `background.js`.
- The AI call is one `fetch` to the Messages API from `background.js`. The `anthropic-dangerous-direct-browser-access` header is required by the API for any browser origin.
- Enterprise sites use optional host permissions, requested from the Settings click, and the panel is registered for them with `chrome.scripting.registerContentScripts`.
- `rules.json` is a copy of `skills/fork-scout/rules.json`; the test suite fails if they differ (`cp skills/fork-scout/rules.json extension/rules.json`).
- Icons: three designs in `assets/icons/` with a side-by-side `preview.png`; `sh assets/icons/build.sh` rebuilds them and copies the chosen one into `extension/icons/`.

## Tests

`node --test extension/test/*.test.js` (Node's built-in runner, no packages). It holds the JavaScript scanner to the same attack cases as the Python one, and covers the copy gate, the AI input and output, the request allowlist, sites and tokens, the panel's scan rules, search, exports, saved scans and release alerts. `background.test.js` runs the real background worker against a fake browser to check which site each request goes to, which token it carries, what GitHub pages may ask for, the answer cache, and that the AI preview equals what is sent.
