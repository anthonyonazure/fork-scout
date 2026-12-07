# fork-scout phase 2: plans (design only, nothing here is built)

Three features that go beyond what a browser extension can do alone, plus the two approved extras that belong with them (picking single commits, and checking licences before merging). Each plan says how it would work, what it needs, the risks, a rough effort, and a recommendation.

## The shared problem: a browser extension cannot run git

An extension has no access to files or programs on the computer. Merging, replaying and deep scanning all need a real copy of the code and the `git` program. There are two ways to give it one, and the plans below use both:

| | GitHub Actions workflow in your own fork | Small helper app on the Mac |
| --- | --- | --- |
| How the extension starts it | One request to GitHub ("run this workflow with these settings"), after a confirmation screen | The browser's native messaging channel to a tiny installed program |
| Needs installing | Nothing on the computer; one workflow file added to your fork (shown in full before it is added) | A helper registered with Edge and Chrome on each computer |
| Where git runs | On GitHub's machine, with a log you can read afterwards | On your Mac, using your own git and the existing skill scripts |
| Good for | Anything whose result lands in your GitHub account | Local dry runs, and jobs that must touch the Mac (building and installing an app) |

Recommendation: use Actions by default (no install, works from any computer, every run leaves a readable log), and add the helper only where something must happen on the Mac itself.

Rules that carry over from phase 1 into everything below: every write shows exactly what will happen and asks each time; nothing from a stranger's fork is ever run (git merges text, it does not execute it, and the workflows never run a stranger's build or tests with secrets available); each pick must pass the same scan and copy gate as forking does today.

---

## 1. Merge forks into one (with single-commit picking and a licence check)

**Built in 0.6.0, except the Enterprise destination.** As planned, with these changes: each chosen commit is scanned on its own (a commit can contain lines the fork later removed); every pick is pinned to the commit the page showed and refused if it has moved; the workflow uses only GitHub's built-in token and the extension never opens the pull request with your account, so copied commits are not run by your own checks until you choose; and combining into an Enterprise site is refused for now.

**What you would see.** Checkboxes on the fork cards in the full results page and a "Combine selected" button. For each chosen fork you pick "the whole fork" or "only some commits", which opens its commit list with checkboxes. You choose where the result goes: a new branch in your github.com fork of the original, or (only when allowed, see below) a company GitHub Enterprise site. You press "Check for clashes" first. That dry run comes back with a report: which forks and commits apply cleanly, which clash and in which files, each pick's licence and scan result, and whether the licences can be combined. Only then can you press "Create branch", which shows the exact repository, branch name and commit list, and says it creates a new branch and never changes your main branch.

**How it works.** Most of the machinery exists in the skill already. `build.py` copies each fork's own commits onto a fresh branch from the original (keeping each author's name), skips a whole fork if it clashes, and never half applies one. `extras/cherry.py` already turns chosen commits into patches and dry runs them. Phase 2 moves that logic into a short workflow (`fork-scout-combine.yml`) in your fork. The extension starts it with the list of picks (fork, the exact commit it was scanned at, and optional commit list) and whether it is a dry run. The workflow re-scans every pick at that exact commit and refuses anything with a serious finding, so the browser's view can never be stale. Merge commits cannot be picked individually; the report explains that their content arrives through the ordinary commits.

**Licence check.** Phase 1 already shows each fork's licence and flags any that differ from the original. The combine report adds a compatibility check: permissive licences (MIT, BSD, ISC, Apache 2.0) can flow into a GPL project; GPL code cannot go into an MIT or Apache project without making the whole result GPL, so that is blocked unless you deliberately accept it; Apache 2.0 into GPL 2.0 only is blocked; a fork with no licence is blocked, because without one nobody has the right to reuse its code; an unrecognised licence is a warning that needs a human. The result carries a provenance file listing every source fork, commit, author and licence, like the skill's private snapshots do. This is guidance, not legal advice.

**Company GitHub Enterprise.** Putting strangers' code into an employer's GitHub Enterprise raises licence and company policy questions (many companies require an open source intake approval first). So it is not a one-click option: the Enterprise destination is off until you turn on "allow outside code into this site" for that site in Settings, with a warning; every run then asks you to tick that the company's policy allows it; the report puts "outside code going into a company site" at the top; and the provenance file is mandatory.

**Needs.** The combine workflow in your fork; a token that can start workflows on that repository; GitHub Actions minutes (small).

**Risks.** Code that merges cleanly can still break when combined, so the result lands as a branch or pull request for your own tests, never straight onto main. A malicious pick is the reason for the re-scan and gate. Licence mistakes are reduced, not removed. The workflow file itself is code you must trust, so it stays short and pins every action to a fixed version.

**Effort.** About 1 to 1.5 weeks: workflow and dry run report 3 to 4 days, commit picking 1 to 2 days, licence check and provenance 1 day, Enterprise policy gate half a day.

**Recommendation.** Build it, Actions based, github.com first, Enterprise destination last and behind the policy gate. Do it after plan 2, which builds the same workflow plumbing on a simpler job.

---

## 2. Sync with the original's latest release, keeping your changes

**Built in 0.4.0.** As planned, with three changes learned on GitHub: the start request asks GitHub for the run's id so the page follows the right run; new repositories do not let workflows open pull requests, so the workflow leaves the branch ready and the extension opens the pull request with your token; and the workflow reports its result as a one-line note on the run, which the page reads back. The macArmyKnife helper button is not built (its own script already keeps it current).

**The model.** Your macArmyKnife build lives on the `mak/main` branch of your vorssaint-utils fork. Its `scripts/sync-upstream.sh` finds the newest stable Vorssaint release, merges it into a scratch copy of `mak/main`, runs the tests, builds and checks the app, installs it, and only then moves `mak/main` forward with a normal push (never a force push). On a clash it changes nothing and writes a report. Worth noting: it merges the release in rather than replaying your changes on top of it. Replaying (a rebase) gives a tidier history but rewrites it, which needs a force push and breaks anything that tracks the branch. Your own setup shows merging works well, so that is the default here, with "replay on a new branch" as an option that never rewrites your main branch.

**What you would see.** On a fork you own, a "Keep up to date" card: the original's newest release (phase 1's release alerts already detect it), how far your branch is behind that release, a "Check for clashes" button, an "Update now" button with a confirmation, and a switch for "do this automatically on each new release".

**How it works.** A workflow in your fork (`fork-scout-sync.yml`) runs on a daily schedule and on demand. It finds the original's newest stable release, merges it into a new `sync/<release>` branch made from your branch, runs your project's own tests (your code plus the original's release, not strangers' code), and opens a pull request into your branch. On a clash it lists the clashing files in the run summary and opens an issue. Automatic mode is just the schedule, so the browser does not need to be open. For branches that simply follow the original's main branch, GitHub's own "sync fork" request is a zero-install shortcut, but it only follows a branch (not a release) and gives up on any clash.

macArmyKnife is the exception: it builds, signs with your keychain and installs on your Mac, which a GitHub machine cannot do. There the extension would keep your script and add a "new Vorssaint release, run the update" button through the helper app.

**Needs.** The sync workflow in your fork; for macArmyKnife, the helper app.

**Risks.** The same clashes can come back every release; the workflow reports them but cannot resolve them for you. Merging an original's release automatically means trusting the original; if it were ever compromised, auto-merge would bring that in, so the default is a pull request and auto-merge is only for forks you mark as trusted, with the phase 1 pattern scan run over what changed since the previous release. A GitHub gotcha: the built-in workflow token cannot push changes to workflow files, so a release that edits the original's workflows needs a token with workflow permission or goes through the pull request.

**Effort.** About 1 week: workflow and the card 3 to 4 days, automatic mode with pull requests 1 day, the helper button for macArmyKnife about 2 more days if wanted.

**Recommendation.** Build this first. It is the smallest, it is proven by your own macArmyKnife setup, phase 1 already spots new releases, and it creates the workflow plumbing plan 1 reuses.

---

## 3. Deeper security scan of a repo or fork

**Browser part built in 0.5.0.** As planned, plus: credentials files are read and flagged only when they hold something that looks real; the lookalike check covers only directly chosen dependencies (indirect ones in lock files were noisy); and important files too big to read are named in the result. The heavy part (whole-history secrets, every file, binary contents) is not built yet.

**How it differs from today's scan.** Today's scan reads only the lines a fork added compared with the original, matches them against 33 tested patterns, and flags new workflow files, added binaries and files GitHub could not show. The extension sees only GitHub's comparison (large files are cut short) and cannot look up dependencies; the skill's `scan.py` adds a vulnerability lookup for newly added pinned dependencies, the gitleaks secret scanner and author context. The deeper scan looks at the whole repository and how it is built and installed, not just the latest changes, and works on a repo that is not a fork too.

**What it would check.**

- **Secrets** across the whole history, not just new lines (gitleaks or trufflehog). Keys are never tried out.
- **Obfuscated or minified code where it does not belong**: very long lines and high-randomness text in source folders, packed `eval` code, large encoded blobs, compared with the original so a normal `dist` folder is not flagged.
- **Install and post-install scripts**: npm `preinstall`, `install`, `postinstall` and `prepare` hooks, Python setup hooks and build backends, Rust `build.rs`, Makefile downloads, and any network call inside them.
- **Suspicious GitHub Actions workflows**: `pull_request_target` that checks out untrusted code, untrusted text pasted into commands, secrets handed to third-party actions, actions pinned to a movable tag instead of a fixed version, self-hosted runners, and over-broad permissions.
- **Binaries** anywhere in the tree, identified by their contents rather than their names, with an optional hash-only lookup.
- **Dependency vulnerabilities** for every locked dependency, through the free OSV database's batch lookup.
- **Typosquatted packages**: dependency names one or two letters away from popular packages, very new packages and scope confusion.
- **OpenSSF Scorecard**: the project's published security practice score, read from the free Scorecard service for public github.com projects.

**Where it runs.** The read-only checks (Scorecard, OSV for lock files fetched through GitHub, workflow and install script analysis, typosquats) can run in the browser with no install. The heavy ones (whole-history secrets, every file's contents, binaries) need a full copy, so they run in an Actions job in your fork with no secrets and read-only access, or in the helper app. Results appear as a "Deep scan" report in plain English, and serious findings feed the same copy gate.

**Risks.** Noise: more checks mean more false alarms, so findings are grouped and tuned. Outside services see what is asked of them (repository names, package names and versions), so the report shows exactly what is sent, the same rule as the AI review; for company Enterprise code, outside lookups are off by default and the heavy checks run inside that site. Big repositories are slow, so there are size limits. A clean deep scan still does not prove a repository is safe.

**Effort.** About 2 to 2.5 weeks: browser layer 1 week, Actions or helper layer 1 week, typosquat lists 2 to 3 days.

**Recommendation.** Build the browser layer second (after plan 2): most of the value, no install, and it makes plan 1's merges safer. Add the heavy layer when merging is in use.

---

## Suggested order

1. Sync with the latest release (plan 2): smallest, already proven, builds the workflow plumbing.
2. Deeper scan, browser layer (plan 3).
3. Merge forks with commit picking and the licence check (plan 1), github.com first.
4. The deep scan's heavy layer, and the Enterprise destination for merges behind the policy gate.
