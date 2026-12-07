#!/usr/bin/env bash
# fork-scout combine: copies chosen changes from several forks onto one new branch of this fork.
#
# The new branch, fork-scout/combine-<id>, starts from the original project's branch. Each pick is fetched at the
# exact commit fork-scout scanned (never "whatever the fork has now"), and its own commits are copied over with
# cherry-pick, keeping each author's name and noting the source commit. A whole-fork pick that clashes is left out
# entirely; in a chosen-commits pick only the clashing commit is left out. Merge commits are never copied (their
# changes arrive through the ordinary commits). A FORK-SCOUT-PROVENANCE.md file records where every change came from.
# Nothing from a fork is run: copying commits only moves text.
#
# Inputs (environment variables, never pasted into the script text):
#   UPSTREAM   the original project, owner/name (from the fork's parent when empty)
#   BASE       the original's branch to start from (its default branch when empty)
#   PICKS      JSON list: [{"fork": "owner/name", "head": "<40 hex>", "commits": "all" or ["<40 hex>", ...],
#              "licence": "MIT", "scan": "no red flags"}], at most 20 picks of at most 250 commits
#   TARGET     the new branch, fork-scout/combine-<id>
#   DRY_RUN    true: only report what would apply; false: push the branch and open a pull request
# Set by GitHub Actions: GITHUB_REPOSITORY, GITHUB_SERVER_URL, GITHUB_STEP_SUMMARY; GH_TOKEN for the gh tool.
# For tests: UPSTREAM_URL, FORK_URL_PREFIX (prefix + owner/name + .git), NO_PR=1, RESULT_FILE.
#
# Exit code: 0 done (all, some or nothing applied, or the branch left ready); 2 every pick clashed; 3 a picked commit
# changes workflow files, which this workflow's token cannot push; 1 anything else.
set -uo pipefail
set +e # GitHub Actions starts bash with -e; this script checks every result itself and must reach finish()

UPSTREAM="${UPSTREAM:-}"
BASE="${BASE:-}"
PICKS="${PICKS:-}"
TARGET="${TARGET:-}"
DRY_RUN="${DRY_RUN:-true}"
SERVER_URL="${GITHUB_SERVER_URL:-https://github.com}"
REPO="${GITHUB_REPOSITORY:-}"
WORK=$(mktemp -d)
PR_URL=""
STATUS_FILE="$WORK/picks.jsonl"
: > "$STATUS_FILE"

STOP_TOKEN="fs$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
echo "::stop-commands::${STOP_TOKEN}" # names and messages below come from strangers' forks

finish() { # status, exit code, message
  local status="$1" code="$2" message="$3"
  echo "::${STOP_TOKEN}::"
  local json
  json=$(FS_STATUS="$status" FS_MESSAGE="$message" FS_UPSTREAM="$UPSTREAM" FS_BASE="$BASE" FS_TARGET="$TARGET" FS_DRY="$DRY_RUN" \
    FS_PR="$PR_URL" FS_PICKS="$STATUS_FILE" python3 -I - <<'PY'
import json, os
e = os.environ
picks = []
with open(e["FS_PICKS"]) as fh:
    for line in fh:
        if line.strip():
            picks.append(json.loads(line))
for p in picks:  # keep the one-line result small; the job summary has everything
    p["clash_files"] = p.get("clash_files", [])[:10]
    p["skipped"] = [{"sha": s["sha"], "files": s["files"][:5]} for s in p.get("skipped", [])[:10]]
print(json.dumps({"v": 1, "kind": "combine", "status": e["FS_STATUS"], "message": e["FS_MESSAGE"], "upstream": e["FS_UPSTREAM"],
                  "base": e["FS_BASE"], "branch": e["FS_TARGET"], "dry_run": e["FS_DRY"] == "true", "pr_url": e["FS_PR"],
                  "picks": picks[:20]}, separators=(",", ":")))
PY
)
  echo "::notice title=fork-scout-result::${json//\%/%25}"
  if [ -n "${RESULT_FILE:-}" ]; then printf '%s\n' "$json" > "$RESULT_FILE"; fi
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    FS_MESSAGE="$message" FS_PICKS="$STATUS_FILE" python3 -I - >> "$GITHUB_STEP_SUMMARY" <<'PY'
import json, os
def code(s):
    return "`" + str(s).replace("`", "'") + "`"
lines = ["## fork-scout combine", "", os.environ["FS_MESSAGE"], ""]
with open(os.environ["FS_PICKS"]) as fh:
    for line in fh:
        if not line.strip():
            continue
        p = json.loads(line)
        lines.append("- " + code(p["fork"]) + ": " + p["status"] + ", " + str(p["applied"]) + " of " + str(p["total"]) + " commits copied")
        for f in p.get("clash_files", []):
            lines.append("  - clashes in " + code(f))
        for s in p.get("skipped", []):
            lines.append("  - left out " + code(s["sha"][:10]) + " (clashes in " + ", ".join(code(f) for f in s["files"]) + ")")
print("\n".join(lines))
PY
  fi
  exit "$code"
}
fail() { finish error 1 "$1"; }
record() { # one pick's outcome, as a JSON line
  FS_FORK="$1" FS_MODE="$2" FS_STATUS="$3" FS_APPLIED="$4" FS_TOTAL="$5" FS_CLASH="$6" FS_SKIPPED="$7" FS_NOTE="$8" python3 -I - >> "$STATUS_FILE" <<'PY'
import json, os
e = os.environ
skipped = []
for line in e["FS_SKIPPED"].split("\n"):
    if line.strip():
        sha, _, files = line.partition(" ")
        skipped.append({"sha": sha, "files": [f for f in files.split("\t") if f]})
print(json.dumps({"fork": e["FS_FORK"], "mode": e["FS_MODE"], "status": e["FS_STATUS"], "applied": int(e["FS_APPLIED"]),
                  "total": int(e["FS_TOTAL"]), "clash_files": [f for f in e["FS_CLASH"].split("\n") if f], "skipped": skipped,
                  "note": e["FS_NOTE"]}))
PY
}

[ "$DRY_RUN" = true ] || [ "$DRY_RUN" = false ] || fail "DRY_RUN must be true or false."
printf '%s' "$TARGET" | grep -Eq '^fork-scout/combine-[A-Za-z0-9-]{4,40}$' || fail "The new branch name is not valid."
git rev-parse --git-dir >/dev/null 2>&1 || fail "This is not a git checkout."

# Check the picks before anything happens; write them one per line: fork, head, commits (all or comma list), licence, scan.
PICK_LINES=$(FS_PICKS="$PICKS" python3 -I - <<'PY'
import json, os, re, sys
try:
    picks = json.loads(os.environ["FS_PICKS"])
except Exception:
    sys.exit(1)
name = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
sha = re.compile(r"^[0-9a-f]{40}$")
word = re.compile(r"^[A-Za-z0-9 .+-]{0,40}$")
if not isinstance(picks, list) or not 1 <= len(picks) <= 20:
    sys.exit(1)
for p in picks:
    if not isinstance(p, dict) or not name.match(str(p.get("fork", ""))) or ".." in p["fork"] or not sha.match(str(p.get("head", ""))):
        sys.exit(1)
    c = p.get("commits", "all")
    if c != "all" and not (isinstance(c, list) and 1 <= len(c) <= 250 and all(isinstance(x, str) and sha.match(x) for x in c)):
        sys.exit(1)
    lic, scan = str(p.get("licence", "")), str(p.get("scan", ""))
    if not word.match(lic) or not word.match(scan):
        sys.exit(1)
    print("\t".join([p["fork"], p["head"], "all" if c == "all" else ",".join(c), lic or "unknown", scan or "unknown"]))
PY
) || fail "The list of picks is not valid."

if [ -z "$UPSTREAM" ]; then
  UPSTREAM=$(gh api "repos/$REPO" --jq '.parent.full_name // empty' 2>/dev/null) || UPSTREAM=""
  [ -n "$UPSTREAM" ] || fail "This repository is not a fork, so there is no original to start from."
fi
printf '%s' "$UPSTREAM" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || fail "The original project's name is not valid."
if [ -z "$BASE" ]; then
  BASE=$(gh api "repos/$UPSTREAM" --jq '.default_branch // empty' 2>/dev/null) || BASE=""
  [ -n "$BASE" ] || BASE=main
fi
git check-ref-format --branch "$BASE" >/dev/null 2>&1 || fail "The original's branch name is not valid."

UP_URL="${UPSTREAM_URL:-$SERVER_URL/$UPSTREAM.git}"
git fetch --quiet --no-tags "$UP_URL" "+refs/heads/$BASE:refs/remotes/fs-upstream/$BASE" || fail "Could not fetch the original project's $BASE branch."
UP_REF="refs/remotes/fs-upstream/$BASE"
git config user.name >/dev/null 2>&1 || git config user.name "github-actions[bot]"
git config user.email >/dev/null 2>&1 || git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git checkout --quiet -B "$TARGET" "$UP_REF" || fail "Could not start the new branch."

APPLIED_TOTAL=0
PICKS_TOTAL=0
CLASHED=0
: > "$WORK/applied.txt"
i=0
while IFS="$(printf '\t')" read -r fork head commits licence scan; do
  [ -n "$fork" ] || continue
  i=$((i + 1)); PICKS_TOTAL=$((PICKS_TOTAL + 1))
  mode=whole; [ "$commits" = all ] || mode=chosen
  ref="refs/fs-picks/$i"
  if ! git fetch --quiet --no-tags "${FORK_URL_PREFIX:-$SERVER_URL/}$fork.git" "+$head:$ref" 2>/dev/null; then
    record "$fork" "$mode" error 0 0 "" "" "could not fetch the scanned commit"; continue
  fi
  [ "$(git rev-parse "$ref")" = "$head" ] || { record "$fork" "$mode" error 0 0 "" "" "fetched the wrong commit"; continue; }
  own=$(git rev-list --reverse --no-merges "$UP_REF..$ref")
  count=$(printf '%s\n' "$own" | grep -c . )
  if [ "$count" -gt 250 ]; then record "$fork" "$mode" skipped 0 "$count" "" "" "more than 250 commits of its own: too many to copy safely"; continue; fi
  if [ "$mode" = chosen ]; then
    wanted=$(printf '%s' "$commits" | tr ',' '\n')
    list=$(printf '%s\n' "$own" | grep -Fx -f <(printf '%s\n' "$wanted"))
    stray=$(printf '%s\n' "$wanted" | grep -Fvx -f <(printf '%s\n' "$own") | grep -c .)
  else
    list="$own"; stray=0
  fi
  total=$(printf '%s\n' "$list" | grep -c .)
  start=$(git rev-parse HEAD)
  applied=0; clash=""; skipped=""
  for c in $list; do
    if git cherry-pick -x --empty=drop --allow-empty-message "$c" >/dev/null 2>&1; then
      applied=$((applied + 1)); printf '%s\t%s\t%s\t%s\n' "$c" "$fork" "$licence" "$scan" >> "$WORK/applied.txt"
    else
      files=$(git diff --name-only --diff-filter=U)
      git cherry-pick --abort >/dev/null 2>&1 || git reset --quiet --hard HEAD
      if [ "$mode" = whole ]; then
        git reset --quiet --hard "$start"
        grep -vF "$(printf '\t%s\t' "$fork")" "$WORK/applied.txt" > "$WORK/applied.tmp"; mv "$WORK/applied.tmp" "$WORK/applied.txt"
        clash="$files"; applied=0; break
      fi
      skipped="$skipped$c $(printf '%s' "$files" | tr '\n' '\t')
"
    fi
  done
  note=""; [ "$stray" -gt 0 ] && note="$stray chosen commit(s) are not among the fork's own commits and were ignored"
  if [ -n "$clash" ]; then status=clash; CLASHED=$((CLASHED + 1))
  elif [ "$applied" -eq 0 ] && [ "$total" -gt 0 ]; then status=clash; CLASHED=$((CLASHED + 1))
  elif [ -n "$skipped" ]; then status=partial
  else status=applied; fi
  APPLIED_TOTAL=$((APPLIED_TOTAL + applied))
  record "$fork" "$mode" "$status" "$applied" "$total" "$clash" "$skipped" "$note"
done <<EOF
$PICK_LINES
EOF

if [ "$APPLIED_TOTAL" -eq 0 ]; then
  if [ "$CLASHED" -gt 0 ] && [ "$CLASHED" -eq "$PICKS_TOTAL" ]; then finish conflicts 2 "Every pick clashed with the original or with an earlier pick, so nothing was copied."; fi
  finish nothing 0 "Nothing was copied: the picks had no commits of their own to bring in."
fi

# Record where every copied change came from, from git itself (commit ids, subjects, authors) plus the licence and scan
# result fork-scout checked. Subjects and names are written as code so they cannot add links or markup.
FS_APPLIED="$WORK/applied.txt" FS_UPSTREAM="$UPSTREAM" FS_BASE="$BASE" FS_BASE_SHA="$(git rev-parse "$UP_REF")" python3 -I - > FORK-SCOUT-PROVENANCE.md <<'PY'
import os, subprocess
def code(s):
    return "`" + str(s).replace("`", "'").replace("\n", " ")[:200] + "`"
e = os.environ
out = ["# Where these changes came from", "",
       "Combined by fork-scout. Each commit below was copied from a fork at the exact commit fork-scout scanned, keeping its author.",
       "", "- Starting point: " + code(e["FS_UPSTREAM"]) + " branch " + code(e["FS_BASE"]) + " at " + code(e["FS_BASE_SHA"]), ""]
by_fork = {}
with open(e["FS_APPLIED"]) as fh:
    for line in fh:
        if line.strip():
            sha, fork, lic, scan = line.rstrip("\n").split("\t")
            by_fork.setdefault((fork, lic, scan), []).append(sha)
for (fork, lic, scan), shas in by_fork.items():
    out += ["## " + code(fork), "", "- Licence: " + code(lic), "- fork-scout scan: " + code(scan), ""]
    for sha in shas:
        subject, author = subprocess.run(["git", "log", "-1", "--format=%s%x1f%an", sha], capture_output=True, text=True).stdout.rstrip("\n").split("\x1f")
        out.append("- " + code(sha[:12]) + " " + code(subject) + " by " + code(author))
    out.append("")
print("\n".join(out))
PY
git add FORK-SCOUT-PROVENANCE.md && git commit --quiet -m "Record where the combined changes came from (fork-scout)" || fail "Could not write the provenance file."

if [ "$CLASHED" -gt 0 ]; then summary="Copied $APPLIED_TOTAL commits; some picks or commits clashed and were left out."
else summary="Copied $APPLIED_TOTAL commits from $PICKS_TOTAL picks without clashes."; fi
if [ "$DRY_RUN" = true ]; then finish "$([ "$CLASHED" -gt 0 ] && echo partial || echo clean)" 0 "$summary Nothing was pushed (this was a check)."; fi

push_err=$(git push --quiet --force origin "refs/heads/$TARGET:refs/heads/$TARGET" 2>&1)
if [ $? -ne 0 ]; then
  case "$push_err" in
    *workflow*|*"refusing to allow"*) finish needs-token 3 "A copied commit changes GitHub workflow files, which this workflow is not allowed to push (on purpose: workflow changes from strangers deserve a careful look). Leave that fork out, or choose its commits without the workflow change." ;;
    *) fail "Could not push the new branch." ;;
  esac
fi

if [ -z "${NO_PR:-}" ]; then
  DEST=$(gh api "repos/$REPO" --jq '.default_branch // empty' 2>/dev/null) || DEST=""
  [ -n "$DEST" ] || DEST=main
  pr_err=$(gh pr create --repo "$REPO" --base "$DEST" --head "$TARGET" --title "Combine changes from $PICKS_TOTAL forks (fork-scout)" \
    --body "Copied $APPLIED_TOTAL commits from $PICKS_TOTAL forks onto the newest $BASE of $UPSTREAM. FORK-SCOUT-PROVENANCE.md lists every commit, its author, its fork's licence and fork-scout's scan result. Review before merging." 2>&1)
  if [ $? -eq 0 ]; then PR_URL=$(printf '%s\n' "$pr_err" | grep -Eo 'https://[^ ]+/pull/[0-9]+' | tail -1)
  else
    case "$pr_err" in
      *"not permitted to create"*) finish branch-pushed 0 "$summary The branch $TARGET is ready. This repository does not let workflows open pull requests, so open it on GitHub after reviewing it." ;;
      *) fail "The branch was pushed, but the pull request could not be opened." ;;
    esac
  fi
fi
finish "$([ "$CLASHED" -gt 0 ] && echo partial || echo clean)" 0 "$summary"
