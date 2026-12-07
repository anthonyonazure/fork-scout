# Changelog

## Unreleased

- Added: browser extension 0.6.0, combine forks (phase 2, step 3).
  - Tick forks on the results page and copy their changes, whole or as chosen commits, onto one new branch of your own fork, starting from the original's newest code. Clashes are left out, authors are kept, and a provenance file records every copied commit.
  - Licence check against the original's licence, with blocks that need explicit acceptance; an original without a licence cannot be combined into.
  - Every pick is re-read before starting, pinned to the commit shown, and scanned as it will be copied (chosen commits one by one).
  - A short workflow in your fork does the copying with GitHub's built-in token only; no pull request is opened with your account. Enterprise destinations are refused for now.
- Added: browser extension 0.5.0, deep scan (phase 2, step 2, browser part).
  - New "Deep scan" page for any repository or fork: the file list (compiled files, key and credentials files, minified code), install and build scripts, workflows in full, disguised code, dependencies from ten lock file formats checked against OSV, lookalike package names, and the OpenSSF Scorecard rating.
  - OSV and OpenSSF Scorecard are the only outside services; the page says what each receives, and they are never asked for Enterprise sites or (unless allowed per scan) private repositories. The background worker builds those requests itself and sends no credentials.
  - Report and spreadsheet downloads.
- Added: browser extension 0.4.0, keep forks up to date (phase 2, step 1).
  - New "Keep forks up to date" page: the original's newest release, your branch's own commits and distance from it, and a pattern scan of what the release changed.
  - A short GitHub Actions workflow (`extension/workflows/`) does the git work in your fork: check for clashes, or bring the release in on a new branch and open a pull request. Merge (default) or replay. Your branch never changes until you merge. Clashes change nothing and list the files.
  - Optional daily check through the `FORK_SCOUT_AUTO` repository variable; it opens pull requests and never merges.
  - Every change is shown in full and sent unchanged after confirmation, with a new per-site token for keeping forks up to date.
  - Tested against local fixture repositories under bash 3.2 and 5, started the way GitHub Actions starts it, and live on GitHub in a private test repository.
- Added: browser extension 0.3.0.
  - Works on GitHub Enterprise sites as well as github.com. Add a site in Settings (the API address is filled in); each site has its own reading and forking tokens, its own "open by itself" switch and its own AI review switch, which starts off for Enterprise sites.
  - The page panel appears on every page inside a repository, can open by itself, rolls up to its title bar or shrinks to a floating icon, and remembers that per site. It scans only while open and when the repository changes, and pauses when GitHub's hourly allowance runs low.
  - GitHub's answers are remembered in memory for 10 minutes and re-checked with ETags after that, so reopening the panel or the results page costs no requests. Comparison answers are trimmed to the fields fork-scout reads, so even a fork far ahead of the original fits.
  - The fork list shows ahead and behind counts, the last commit date, stars, whether a fork has commits of its own, and its licence (flagged when it differs from the original's). Untouched copies are kept but hidden by default.
  - Clicking a fork opens it in the same tab; Cmd or Ctrl click opens a new tab.
  - Pattern search page: a plain-language form over name, description, README text, topics, language, stars, last updated and file contents, with the generated GitHub query shown, a pattern tester, and saved searches.
  - Release alerts: watch a repository and get a toolbar count (and optionally a notification) when the original project publishes a new release.
  - Spreadsheet (CSV) and Markdown exports of fork lists and search results; saved scans that rerun with one click.
  - AI review now shows exactly what will be sent (text, model, size, destination) before sending, and sends that stored request unchanged. The fork confirmation names the site, the account and the exact request.
  - Three icon designs (`assets/icons/`); design 3 (a fork on a radar screen) is the toolbar and panel icon.
  - Tests: 123 JavaScript tests, including the real background worker run against a fake browser; CI now runs them.
- Added: `docs/phase-2-plans.md` (design only): merging forks with commit picking and a licence check, syncing with the original's latest release, and a deeper security scan.
- Added: bad-fork regression suite (`tests/test_bad_forks.py`) and `TEST-REPORT.md`.
- Fixed: shell startup file edits are now flagged (the rule could not match before a dot).
- Fixed: a fork whose changed file list hit GitHub's 300 file cap is now flagged instead of silently half scanned.
- Fixed: `exec`/`eval` of decoded text is now serious; more credential stores, Stripe style keys, hidden characters and CI text injection are flagged; dependencies fetched from a raw address are listed as unchecked; auto-loaded test setup files are no longer capped at minor.
- Added: browser extension in `extension/` (0.2.0): ranked fork list and pattern scan on GitHub repo pages, a full results page, optional AI review with your own Anthropic key, and optional one-click forking behind the same safety gate as the skill.
- Changed: attack cases moved to `tests/cases.json`, shared by the Python and JavaScript tests.
- Changed: scan rules moved into `skills/fork-scout/rules.json`, read by the scripts and ready for a browser extension to share. Python and JavaScript matched on all 33 test cases.
- Changed: medium scan findings now need `--accept-concerns` even when the reviewer says clear.

- Fixed: `snapshot.py` now copies every tracked file. It used `git archive`, which silently drops files a project marks export-ignore (often its tests). It also refuses links that point outside the project.

## 0.1.0

First public release.

- Browse the forks of a repo as a numbered, readable list. Search by repo, URL, topic, project name or `@person`, and filter forks by feature with `--find`.
- Forks ranked by recent activity, closeness to the original and real change, not by stars. Docs-only forks sink.
- Background security check on the forks you pick: pattern scan of what the fork added, workflow files, new packages checked against OSV, secret scan, author context.
- Independent reviewer brief and a recorded verdict, tied to the exact commit.
- A gate that stops copying unless the scan and review match the fork's current commit.
- Copy by adopting a fork (private snapshot, or GitHub fork) or by building on the original with chosen forks' features.
- Extras: compare forks, single-commit patches, watch for changes, draft pull request.
