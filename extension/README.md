# fork-scout browser extension (version 0.3.0)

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

## Sites and tokens

github.com is built in. To add a GitHub Enterprise site, type its address in Settings (for example `github.mycompany.com` or `mycompany.ghe.com`); the API address is filled in for you (`https://<site>/api/v3`). The browser asks for permission to read that site, which the panel needs to appear there. Each site keeps its own tokens, stored only in this browser and sent only to that site's API.

| Tier | Needs | You get |
| --- | --- | --- |
| Nothing set up (github.com) | Nothing | The panel, the scan, search. GitHub allows about 60 requests an hour without a token, so a scan looks at up to 12 forks |
| Reading token | A read-only token for the site (required on Enterprise sites, which refuse anonymous requests) | 5,000 requests an hour on github.com, up to 30 forks a scan, file contents search |
| AI review | Your own Anthropic API key, and AI review allowed for that site (on for github.com, **off by default for Enterprise sites**) | A plain-English summary and second opinion per fork. **Sends the fork's changed code to Anthropic; your key is billed.** Before anything is sent you see the exact text, model, size and destination |
| Forking | A separate token that can create forks on that site | A "Fork a copy" button, behind a confirmation screen every time |

## Safety design

- **The scan is never optional.** A serious finding blocks forking whatever the AI says. Medium findings and AI "concerns" need you to tick an acceptance box. The AI can only make the outcome stricter.
- **Every write asks first, every time.** The only write is forking. Its confirmation names the site, your account there, the exact request (`POST .../repos/<fork>/forks` with `default_branch_only`), what it creates, the visibility, the licence, and the scan and AI results.
- **The AI review shows what it sends.** The preview is built and stored by the background worker, and the send uses that stored request unchanged, so what you read is exactly what goes out. It is used once.
- **Tokens stay with their site.** A request from a GitHub page goes to the site that page is on, whatever it asks for. Only the extension's own pages may name a site, and only one from your list. API addresses must be on the site itself (or its `api.` sub-site), over https.
- **Least reach.** GitHub pages may ask only for a short list of read requests (`policy.js`); search and README reads are for the extension's own pages; forking, the AI call and anything using a write token are refused from GitHub pages. The page script never touches stored tokens.
- **Remembered answers stay in memory.** The answer cache uses session storage, which lives in memory and is cleared when the browser closes, so fork code is never written to disk by the cache.
- **Plain text only.** Names, commit titles, file names and AI text are inserted as text, never as HTML. Spreadsheet exports neutralise cells that look like formulas; Markdown exports escape markup.
- A clean result means "no red flags found", never "safe". Nothing from a fork is ever run, and forking installs nothing.

## Not in the extension

Combining several forks into one, replaying your changes on a new upstream release, the private one-commit snapshot, and the independent Claude Code reviewer stay in the skill (or are planned; see `docs/phase-2-plans.md`).

## Notes for reviewers

- No build step and no third-party code. Each file is a plain script: `hosts.js` (sites), `policy.js` (allowed requests), `cache.js`, `core.js` (fork list), `scanlib.js` (scan rules), `review.js` (AI input and output), `searchlib.js`, `export.js`, `watch.js`, then the pages and `background.js`.
- The AI call is one `fetch` to the Messages API from `background.js`. The `anthropic-dangerous-direct-browser-access` header is required by the API for any browser origin.
- Enterprise sites use optional host permissions, requested from the Settings click, and the panel is registered for them with `chrome.scripting.registerContentScripts`.
- `rules.json` is a copy of `skills/fork-scout/rules.json`; the test suite fails if they differ (`cp skills/fork-scout/rules.json extension/rules.json`).
- Icons: three designs in `assets/icons/` with a side-by-side `preview.png`; `sh assets/icons/build.sh` rebuilds them and copies the chosen one into `extension/icons/`.

## Tests

`node --test extension/test/*.test.js` (Node's built-in runner, no packages). It holds the JavaScript scanner to the same attack cases as the Python one, and covers the copy gate, the AI input and output, the request allowlist, sites and tokens, the panel's scan rules, search, exports, saved scans and release alerts. `background.test.js` runs the real background worker against a fake browser to check which site each request goes to, which token it carries, what GitHub pages may ask for, the answer cache, and that the AI preview equals what is sent.
