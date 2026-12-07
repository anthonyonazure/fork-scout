#!/usr/bin/env bash
# fork-scout sync: brings the original project's newest release into this fork, keeping the fork's own changes.
#
# It never changes the fork's branch. It makes a new branch, fork-scout/sync-<release>, from the fork's branch,
# brings the release in (merge mode merges it, like a normal "merge upstream"; replay mode re-applies the fork's own
# commits on top of the release), and, unless this is a dry run, pushes that branch and opens a pull request into the
# fork's branch. Merging that pull request is the step that updates the fork, and it is the owner's to take.
# On a clash it changes nothing and lists the clashing files.
#
# Inputs (environment variables, never pasted into the script text):
#   UPSTREAM            original project, owner/name (found from the fork's parent when empty)
#   BRANCH              the fork's branch to update (the default branch when empty)
#   MODE                merge (default) or replay
#   DRY_RUN             true: only check for clashes; false: push the branch and open the pull request
#   TARGET_TAG          use this release tag instead of the newest one
#   INCLUDE_PRERELEASE  true: also consider pre-releases
# Set by GitHub Actions: GITHUB_REPOSITORY, GITHUB_SERVER_URL, GITHUB_STEP_SUMMARY; GH_TOKEN for the gh tool.
# For tests: UPSTREAM_URL (a git address to fetch the original from), NO_PR=1 (push but do not open a pull request),
# RESULT_FILE (where to write the result as JSON).
#
# Result: one line "fork-scout-result" annotation with a small JSON object, a job summary, and the exit code:
# 0 up to date, clean, branch pushed (pull request left to fork-scout), pull request already open, or no releases;
# 2 clashes; 3 needs a token; 1 anything else.
set -uo pipefail
# GitHub Actions starts bash with -e (stop at the first failing command). This script checks every result itself and
# must always reach finish() to report, so switch that off.
set +e

UPSTREAM="${UPSTREAM:-}"
BRANCH="${BRANCH:-}"
MODE="${MODE:-merge}"
DRY_RUN="${DRY_RUN:-true}"
TARGET_TAG="${TARGET_TAG:-}"
INCLUDE_PRERELEASE="${INCLUDE_PRERELEASE:-false}"
SERVER_URL="${GITHUB_SERVER_URL:-https://github.com}"
REPO="${GITHUB_REPOSITORY:-}"

TAG=""
AHEAD=0
BEHIND=0
SYNC_BRANCH=""
PR_URL=""
CONFLICTS=""

# Text from the original project (tag and file names) is written by strangers. Stop GitHub from reading any of it
# as a workflow command while git runs, and only print it inside JSON or code spans.
STOP_TOKEN="fs$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
commands_off() { echo "::stop-commands::${STOP_TOKEN}"; }
commands_on() { echo "::${STOP_TOKEN}::"; }

finish() { # status, exit code, message
  local status="$1" code="$2" message="$3"
  commands_on
  local json
  json=$(FS_STATUS="$status" FS_MESSAGE="$message" FS_TAG="$TAG" FS_UPSTREAM="$UPSTREAM" FS_BRANCH="$BRANCH" FS_MODE="$MODE" \
    FS_DRY="$DRY_RUN" FS_AHEAD="$AHEAD" FS_BEHIND="$BEHIND" FS_SYNC="$SYNC_BRANCH" FS_PR="$PR_URL" FS_CONFLICTS="$CONFLICTS" \
    python3 -I - <<'PY'
import json, os
e = os.environ
conflicts = [c for c in e["FS_CONFLICTS"].split("\n") if c][:50]
print(json.dumps({"v": 1, "status": e["FS_STATUS"], "message": e["FS_MESSAGE"], "tag": e["FS_TAG"], "upstream": e["FS_UPSTREAM"],
                  "branch": e["FS_BRANCH"], "mode": e["FS_MODE"], "dry_run": e["FS_DRY"] == "true",
                  "ahead": int(e["FS_AHEAD"] or 0), "behind": int(e["FS_BEHIND"] or 0), "sync_branch": e["FS_SYNC"],
                  "pr_url": e["FS_PR"], "conflicts": conflicts}, separators=(",", ":")))
PY
)
  # Workflow command values must escape %, CR and LF; the JSON is one line already.
  echo "::notice title=fork-scout-result::${json//\%/%25}"
  if [ -n "${RESULT_FILE:-}" ]; then printf '%s\n' "$json" > "$RESULT_FILE"; fi
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    FS_JSON="$json" python3 -I - >> "$GITHUB_STEP_SUMMARY" <<'PY'
import json, os
r = json.loads(os.environ["FS_JSON"])
def code(s):
    return "`" + str(s).replace("`", "'") + "`"
lines = ["## fork-scout sync", "", r["message"], ""]
if r["tag"]:
    lines.append("- Release: " + code(r["tag"]) + " of " + code(r["upstream"]))
lines.append("- Your branch: " + code(r["branch"]) + ", " + str(r["ahead"]) + " commits of its own, "
             + str(r["behind"]) + " commits behind the release")
if r["pr_url"]:
    lines.append("- Pull request: " + r["pr_url"])
if r["conflicts"]:
    lines += ["", "Files that clash:", ""] + ["- " + code(c) for c in r["conflicts"]]
print("\n".join(lines))
PY
  fi
  exit "$code"
}

fail() { finish error 1 "$1"; }

valid_tag() { # a release tag safe to use as a git ref and in a branch name
  case "$1" in -*|*..*|*@\{*|*//*|*/|/*) return 1 ;; esac
  printf '%s' "$1" | grep -Eq '^[A-Za-z0-9._/+-]{1,100}$' || return 1
  git check-ref-format "refs/tags/$1" >/dev/null 2>&1
}

commands_off

[ "$MODE" = merge ] || [ "$MODE" = replay ] || fail "Unknown mode. Use merge or replay."
[ "$DRY_RUN" = true ] || [ "$DRY_RUN" = false ] || fail "DRY_RUN must be true or false."
git rev-parse --git-dir >/dev/null 2>&1 || fail "This is not a git checkout."

if [ -z "$UPSTREAM" ]; then
  UPSTREAM=$(gh api "repos/$REPO" --jq '.parent.full_name // empty' 2>/dev/null) || UPSTREAM=""
  [ -n "$UPSTREAM" ] || fail "This repository is not a fork, so there is no original to follow. Set the FORK_SCOUT_UPSTREAM variable to owner/name."
fi
printf '%s' "$UPSTREAM" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || fail "The original project's name is not valid."

if [ -z "$BRANCH" ] && [ -n "$REPO" ]; then
  BRANCH=$(gh api "repos/$REPO" --jq '.default_branch // empty' 2>/dev/null) || BRANCH=""
fi
if [ -z "$BRANCH" ]; then
  BRANCH=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##') || BRANCH=""
  [ -n "$BRANCH" ] || BRANCH=main
fi
git check-ref-format --branch "$BRANCH" >/dev/null 2>&1 || fail "The branch name is not valid."
git fetch --quiet --no-tags origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" || fail "Could not read the branch $BRANCH of this repository."

if [ -n "$TARGET_TAG" ]; then
  TAG="$TARGET_TAG"
elif [ "$INCLUDE_PRERELEASE" = true ]; then
  TAG=$(gh api "repos/$UPSTREAM/releases?per_page=20" --jq '[.[] | select(.draft | not)][0].tag_name // empty' 2>/dev/null) || TAG=""
else
  TAG=$(gh api "repos/$UPSTREAM/releases/latest" --jq '.tag_name // empty' 2>/dev/null) || TAG=""
fi
if [ -z "$TAG" ]; then finish no-release 0 "The original project has not published a release yet, so there is nothing to bring in."; fi
valid_tag "$TAG" || { TAG=""; fail "The original project's newest release has an unusual name, so it was not used."; }

URL="${UPSTREAM_URL:-$SERVER_URL/$UPSTREAM.git}"
git fetch --quiet --no-tags "$URL" "+refs/tags/$TAG:refs/tags/$TAG" || fail "Could not fetch release $TAG from the original project."

counts=$(git rev-list --left-right --count "refs/tags/$TAG...refs/remotes/origin/$BRANCH") || fail "Could not compare the release with your branch."
BEHIND=$(printf '%s' "$counts" | awk '{print $1}')
AHEAD=$(printf '%s' "$counts" | awk '{print $2}')

if git merge-base --is-ancestor "refs/tags/$TAG" "refs/remotes/origin/$BRANCH"; then
  finish up-to-date 0 "Your branch already includes release $TAG."
fi

SYNC_BRANCH="fork-scout/sync-$(printf '%s' "$TAG" | tr '/+' '--')"
git check-ref-format --branch "$SYNC_BRANCH" >/dev/null 2>&1 || fail "Could not make a branch name for release $TAG."

if [ "$DRY_RUN" = false ] && [ -z "${NO_PR:-}" ]; then
  PR_URL=$(gh pr list --repo "$REPO" --head "$SYNC_BRANCH" --base "$BRANCH" --state open --json url --jq '.[0].url // empty' 2>/dev/null) || PR_URL=""
  if [ -n "$PR_URL" ]; then finish pr-exists 0 "A pull request bringing in release $TAG is already open."; fi
fi

git config user.name >/dev/null 2>&1 || git config user.name "github-actions[bot]"
git config user.email >/dev/null 2>&1 || git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git checkout --quiet -B "$SYNC_BRANCH" "refs/remotes/origin/$BRANCH" || fail "Could not start the sync branch."

if [ "$MODE" = merge ]; then
  if ! git merge --quiet --no-ff --no-edit -m "Bring in release $TAG of $UPSTREAM (fork-scout)" "refs/tags/$TAG" >/dev/null 2>&1; then
    CONFLICTS=$(git diff --name-only --diff-filter=U)
    git merge --abort >/dev/null 2>&1
    finish conflicts 2 "Release $TAG clashes with your changes, so nothing was changed. The files below need a person to combine them."
  fi
else
  base=$(git merge-base "refs/tags/$TAG" "refs/remotes/origin/$BRANCH") || fail "Your branch and the release share no history."
  if ! git rebase --quiet --empty=drop --onto "refs/tags/$TAG" "$base" >/dev/null 2>&1; then
    CONFLICTS=$(git diff --name-only --diff-filter=U)
    git rebase --abort >/dev/null 2>&1
    finish conflicts 2 "Replaying your commits on release $TAG clashes, so nothing was changed. The files below need a person to combine them."
  fi
fi

if [ "$DRY_RUN" = true ]; then
  finish clean 0 "Release $TAG can be brought in without clashes. Nothing was pushed (this was a check)."
fi

push_err=$(git push --quiet --force origin "refs/heads/$SYNC_BRANCH:refs/heads/$SYNC_BRANCH" 2>&1)
if [ $? -ne 0 ]; then
  case "$push_err" in
    *workflow*|*"refusing to allow"*)
      finish needs-token 3 "Release $TAG changes GitHub workflow files, which the built-in token is not allowed to push. Add a FORK_SCOUT_TOKEN secret with workflow permission and run it again." ;;
    *) fail "Could not push the sync branch." ;;
  esac
fi

if [ -z "${NO_PR:-}" ]; then
  body="This brings release $TAG of $UPSTREAM into $BRANCH (mode: $MODE). Your branch has $AHEAD commits of its own and was $BEHIND commits behind the release.

Nothing changes on $BRANCH until you merge this pull request. Opened by the fork-scout sync workflow."
  pr_err=$(gh pr create --repo "$REPO" --base "$BRANCH" --head "$SYNC_BRANCH" --title "Bring in $UPSTREAM release $TAG" --body "$body" 2>&1)
  if [ $? -eq 0 ]; then
    PR_URL=$(printf '%s\n' "$pr_err" | grep -Eo 'https://[^ ]+/pull/[0-9]+' | tail -1)
  else
    case "$pr_err" in
      *"not permitted to create"*)
        # New repositories do not let workflows open pull requests unless a setting is switched on. The branch is
        # ready, so this is still a success: fork-scout (or the owner) opens the pull request instead.
        finish branch-pushed 0 "Release $TAG was brought in on $SYNC_BRANCH without clashes. This repository does not let workflows open pull requests, so open it from fork-scout." ;;
      *) fail "The sync branch was pushed, but the pull request could not be opened." ;;
    esac
  fi
fi

finish clean 0 "Release $TAG was brought in on $SYNC_BRANCH without clashes. Merge the pull request to update $BRANCH."
