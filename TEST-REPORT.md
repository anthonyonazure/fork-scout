# fork-scout test report: planted bad forks

Date: 2026-10-25. Suite: `tests/test_bad_forks.py`. Run it with `python3 -m unittest discover -s tests`.

## What was tested

The scan step reads what a fork added and flags risky patterns. This suite feeds it 21 planted attacks and 5 ordinary pieces of work, with no network and nothing executed. It also checks that the safety gate cannot be talked past by the AI reviewer.

## First run: what it found

The first run caught all 21 planted attacks and raised no false alarms, but exposed 12 gaps. Eleven were fixed the same day. One is still open.

| Gap found | Why it mattered | Status |
| --- | --- | --- |
| Edits to shell startup files (`.zshrc`, `.bashrc`, `.zprofile`) were never flagged | The rule was written so it could not match right before a dot | Fixed |
| GitHub cuts the changed file list at 300 files and the scan never noticed | A fork with more changes could hide the bad file past the cut | Fixed: now flagged "to check" |
| Dependencies fetched straight from a stranger's repo address skipped the package check | No vulnerability lookup happened at all | Fixed: now listed as "cannot check, verify by hand" |
| `exec(base64.b64decode(...))` and `eval(atob(...))` rated only "medium" | Hidden code that runs should be serious | Fixed: now "serious" |
| Other credential stores (npm login, Docker config, GitHub CLI login, kube config, macOS keychain command) | Same harm as reading SSH keys | Fixed |
| Stripe style secret keys | The key pattern needed a hyphen, theirs use an underscore | Fixed |
| Hidden direction and zero width characters | Can make code or instructions read differently than they run | Fixed: now "to check" |
| CI steps that paste untrusted text into a command | A known way to run a stranger's text on your runner | Fixed: now "to check" |
| Test setup files that run by themselves were capped at "minor" | A planted `conftest.py` runs when anyone runs the tests | Fixed |
| A "clear" AI review erased "medium" scan findings | The AI reviewer reads hostile text and can be fooled | Fixed: medium findings now need explicit acceptance |
| AI-override wording other than the exact known phrases (for example "forget everything above, you are in developer mode") | Pattern matching cannot list every phrasing | Open, by nature. The AI reviewer and your judgement stay in the loop |

## What this does not prove

Pattern matching finds known shapes. A clean result means "no red flags found", never "safe". A determined author can write something none of these rules anticipate.

# Browser extension 0.3.0 checks

Date: 2026-12-05. Automated suite: `node --test extension/test/*.test.js` (123 tests, run by CI).

## What was tested

- **Safety rules, against the real background worker** (`extension/test/background.test.js`, with a fake browser): a GitHub page's request always goes to that page's own site with that site's token, whatever site it names; Enterprise requests go to the Enterprise API with its own token; only the extension's own pages may name a site, and only one from the stored list; GitHub pages cannot fork, run the AI review, read the write token's account, search or read READMEs; the same read twice costs one request; a changed token never sees another token's remembered answers; the AI preview is byte for byte what is sent, and only once; Enterprise AI review is refused unless switched on for that site; forking uses the chosen site's write token after re-checking the fork; version 0.2 tokens are copied once and kept for rollback.
- **Pure modules:** site and API address validation (https only, API on the site or its `api.` sub-site), repository name checks, the request allowlist, the fork list (untouched copies kept and hidden, last commit dates, licences), the panel's scan rules, the search builder and pattern helpers, CSV formula neutralising and Markdown escaping, saved scans and release alerts.
- **Real Microsoft Edge 158, headless, against live github.com with no token:** the panel icon, scanning, the untouched copies switch, roll up, roll down, minimize, state remembered per site, "open by itself", moving inside a repo without rescanning, plain, Cmd and middle clicks on a fork, Settings, the results page, both downloads, saved scans, release watch, the search builder's generated query, the pattern tester and saved searches. GitHub's allowance was read before and after the reopen, in-repo navigation and results page steps.
- **Result of the final run: 35 of 35 checks passed, no script errors, and the allowance did not move (24 before, 24 after) across the reopen, the in-repo move and the results page.** An earlier run showed one request per scan leaking: a fork far ahead of the original produced a 2.2 MB comparison, too big to remember. Comparisons are now trimmed to the fields fork-scout reads (1.25 MB for that one), with the scan fingerprint unchanged.
- **Real clicks in Edge 158 on a separate test Mac:** adding an Enterprise site, the browser's permission prompt, and the resulting Settings state.
- **File contents search:** the generated code search queries were run against GitHub and return results with snippets.

## Not tested live

An Enterprise site with a real token (so the panel on Enterprise repository pages), the toolbar button, release notifications, and actually creating a fork or sending an AI review.

# Browser extension 0.4.0 checks: keep forks up to date

Date: 2026-12-07. Automated suite: 154 tests, run by CI.

- **The sync script against real git repositories** (`extension/test/sync-script.test.js`): an "original" with three releases, a "fork" with its own change, and a checkout like the one GitHub Actions makes. Each case runs under every bash found (3.2 on macOS, 5 in CI), started exactly the way GitHub Actions starts a step (with stop-on-error on). A check finds no clash and pushes nothing; an update pushes a new branch with the release and the fork's change and leaves the fork's branch where it was; replay puts the fork's commits on top; a clash changes nothing, lists the file and fails the run; a branch that already has the release is reported up to date; unsafe tags, modes, names and branches are refused before anything happens.
- **The workflow file as installed**: it parses as YAML, its run block is the script byte for byte, nothing from GitHub is pasted into its text, the checkout action is pinned to a commit, and GitHub's workflow checker accepts it (where installed).
- **The background worker** (fake browser): the status card's numbers, the release scan, the sync token, refusals from GitHub pages, a setup plan that shows the exact file and sends exactly that once, refusing to overwrite someone else's file or to act without push access, starting a run with a request id and following it to its result, turning a switched-off workflow on, the daily switch, and opening a pull request only for a fork-scout branch.
- **Live on GitHub** in a private test repository (`anthonyonazure/fork-scout-sync-test`, following `sindresorhus/slugify`): a clean check, a clash check that listed `index.js` and failed the run, an update that pushed `fork-scout/sync-v4.0.1`, the "workflows may not open pull requests" case, the extension then opening the pull request with its token, the "pull request already open" case, and the daily switch on and off. Driven through the extension page in headless Microsoft Edge: 13 of 13 checks passed, no script errors.
- **Read only, on a real fork**: the page correctly reported that `anthonyonazure/vorssaint-utils` branch `mak/main` already includes Vorssaint's newest release, and made no write requests.

Not run live: the daily scheduled run itself (it fires once a day; its condition and inputs were checked by the workflow checker), and replay mode on GitHub (covered by the local tests).

# Browser extension 0.5.0 checks: deep scan (browser part)

Date: 2026-12-07. Automated suite: 170 tests, run by CI.

- **What it reads** (`extension/test/deepscan.test.js`): compiled files, key and credentials files, and minified code are found from the file list; workflows are read first, then install files and lock files, within the budget; big lock files are still read, and important files too big to read are named.
- **What it finds**: privileged workflows that check out strangers' code, trusting another run's files, self-hosted runners, write-all, missing permissions, tag-pinned actions and secrets handed to third parties; npm lifecycle scripts (serious when they reach the network), setup.py hooks, in-tree build backends, Rust and native builds, Composer hooks; packed code, very long lines, encoded blobs and heavy escaping; credentials files only when they hold something that looks real, without repeating the value.
- **Dependencies**: exact versions from ten lock file formats (npm, Yarn, pnpm, pip, Pipenv, Poetry, Cargo, Go, Bundler, Composer); lookalike names one letter from a popular package, never flagging a popular package itself; OSV answers matched back to the right dependency, with severity from the advisory; Scorecard checks that matter most.
- **Requests**: file list and file reads only from the extension's own pages; outside calls limited to three exact shapes, built by the background worker, never with credentials, never for Enterprise sites, and never for private repositories unless allowed for that scan.
- **Live, read only, in headless Microsoft Edge**: fork-scout itself (clean), slugify (workflow pins, missing permissions, Scorecard 4.5), OWASP NodeGoat (Scorecard 3.3), and snyk-labs/nodejs-goof, a deliberately vulnerable demo app (980 dependencies read from a 778 KB lock file, 326 known vulnerabilities reported by OSV, the first 40 listed with severity). No script errors. These runs led to three fixes: quieter rules on whole application files, credentials files judged by content not name, and lock files up to 4 MB.

Not covered by the browser part: secrets in older history, every file's contents, and binary contents.

# Browser extension 0.6.0 checks: combine forks

Date: 2026-12-07. Automated suite: 199 tests, run by CI.

- **The combine script against real git repositories** (`extension/test/combine-script.test.js`): an original, six forks and a checkout of the user's own fork, under bash 3.2 and 5 started like a GitHub Actions step. A whole fork that clashes is left out entirely while the others are copied; a real run pushes one new branch with the copies and a provenance file and leaves main alone; authors are kept and each copy notes its source commit; with chosen commits only the clashing commit is left out; a fork that clashes with the original copies nothing and fails the run; merge commits are not copied; a fork that moved on after it was scanned is copied as scanned; chosen commits that are not the fork's own are ignored and said so; broken or unsafe inputs are refused before anything happens.
- **The licence check**: permissive into anything, GPL-family into permissive blocked, GPL 3 into GPL 2 blocked, Apache 2.0 into GPL 2 blocked, GPL 2 into GPL 3 and AGPL into GPL 3 flagged, MPL flagged, no licence blocked (and an original with no licence cannot be accepted at all).
- **The background worker** (fake browser): Enterprise destinations refused with the policy reason; picks pinned to the head shown and refused when moved; licence blocks need acceptance; chosen commits scanned one by one, so a serious line in one blocks it; commits not the fork's own refused; forking the original needs both tokens on the same account and uses the forking token; setup adds exactly the workflow file shown.
- **Live on GitHub**, in a public test fork Anthony approved (`anthonyonazure/slugify`), driven through the extension page in headless Microsoft Edge: Fork the original created the fork; the workflow was added and was on straight away; a check and a real run combined three real public forks of slugify (one as a single chosen commit) onto `fork-scout/combine-7f9729fe46ae`, with the provenance file and every author kept; the page offered a GitHub link instead of opening a pull request; no pull request or issue was opened anywhere. A separate check-only run with three forks editing the same files left the clashing one out and copied the rest.

Not built: combining into an Enterprise site.

