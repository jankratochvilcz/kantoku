#!/usr/bin/env bash
# Open (or reuse) the pull request for the current branch.
#
# Wire this into the `accept` phase gate so a run that reaches final sign-off
# always lands as a PR:
#
#   { "label": "open-pr", "run": ["kantoku:open-pr"] }          # base = repo default branch
#   { "label": "open-pr", "run": ["kantoku:open-pr", "main"] }  # explicit base
#
# It is idempotent: if a PR for this branch already exists it pushes any new
# commits and prints the URL, so re-submitting the accept phase is safe.
#
# It never creates commits — kantoku's `commit-push` approval gate governs those.
# This only pushes what is already committed and files the PR.
#
# Environment:
#   KANTOKU_PR_REMOTE   git remote to push to (default: origin)
#   KANTOKU_PR_DRAFT    set to 1 to open the PR as a draft
set -euo pipefail

REMOTE="${KANTOKU_PR_REMOTE:-origin}"

fail() {
	echo "kantoku open-pr: $1" >&2
	exit 1
}

command -v git >/dev/null 2>&1 || fail "git is required but was not found on PATH"
command -v gh >/dev/null 2>&1 || fail "the GitHub CLI (gh) is required but was not found on PATH"
gh auth status >/dev/null 2>&1 || fail "gh is not authenticated — run 'gh auth login' (or set GH_TOKEN)"

# Gate commands run with cwd = the consuming repo (or a subdirectory of it when
# the command sets `cwd`), so anchor on the enclosing work tree.
ROOT_DIR="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "not inside a git work tree"
cd "$ROOT_DIR"

# Base branch: explicit argument, else the repository's default branch, else main.
BASE_BRANCH="${1:-}"
if [ -z "$BASE_BRANCH" ]; then
	BASE_BRANCH="$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name 2>/dev/null || true)"
	BASE_BRANCH="${BASE_BRANCH:-main}"
fi

BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" ||
	fail "could not resolve the current branch (is this a fresh repo with no commits?)"
[ "$BRANCH" != "HEAD" ] || fail "detached HEAD — check out a branch before opening a PR"
[ "$BRANCH" != "$BASE_BRANCH" ] ||
	fail "refusing to open a PR from $BASE_BRANCH into itself — work on a feature branch"

if [ -n "$(git status --porcelain)" ]; then
	echo "kantoku open-pr: working tree has uncommitted changes — commit them before the accept gate:" >&2
	git status --short >&2
	exit 1
fi

git fetch --quiet "$REMOTE" "$BASE_BRANCH" || fail "could not fetch $REMOTE/$BASE_BRANCH"
if [ "$(git rev-list --count "$REMOTE/$BASE_BRANCH..HEAD")" -eq 0 ]; then
	fail "no commits on $BRANCH ahead of $REMOTE/$BASE_BRANCH — nothing to open a PR for"
fi

echo "==> Pushing $BRANCH to $REMOTE"
git push --quiet --set-upstream "$REMOTE" "$BRANCH"

if PR_URL="$(gh pr view "$BRANCH" --json url --jq .url 2>/dev/null)" && [ -n "$PR_URL" ]; then
	echo "==> Pull request already open: $PR_URL"
	exit 0
fi

echo "==> Opening pull request against $BASE_BRANCH"
if [ "${KANTOKU_PR_DRAFT:-}" = "1" ]; then
	PR_URL="$(gh pr create --base "$BASE_BRANCH" --head "$BRANCH" --fill --draft)"
else
	PR_URL="$(gh pr create --base "$BASE_BRANCH" --head "$BRANCH" --fill)"
fi
echo "==> Pull request opened: $PR_URL"
