#!/usr/bin/env bash
# Fail the gate unless the working branch already contains the default branch tip.
#
#   { "label": "branch-freshness", "run": ["kantoku:require-fresh-branch"] }
#   { "label": "branch-freshness", "run": ["kantoku:require-fresh-branch", "main"] }
#
# It FETCHES, it never pulls: a pull would merge upstream into the branch under
# judgement and create a commit during a phase whose `commit-push` approval has
# not been granted. Rebasing is the agent's job — this only decides whether one
# is needed and prints the command. The only ref it writes is the base branch's
# remote-tracking ref.
#
# Exit 0 when the branch is fresh, and when the check does not apply: no remote,
# already on the base branch, or disabled. Exit 1 when the branch is stale, or
# when the verdict cannot be reached (unreachable remote, detached HEAD, an
# interrupted rebase) — a gate that cannot check does not report green.
#
# A dirty working tree is not a failure on its own: during `implementation` the
# agent has deliberately not committed yet. It is only reported when the branch
# is ALSO stale, because then it blocks the rebase being asked for.
#
# Environment:
#   KANTOKU_BRANCH_FRESHNESS   off|0|false|no to skip entirely (air-gapped CI)
#   KANTOKU_FRESHNESS_REMOTE   remote to compare against (default: origin)
set -euo pipefail

# Every exit path ends with one `==>` line carrying the verdict. gates.mjs keeps
# only the last 60 non-empty lines of output as the check detail, so it goes last.
pass() {
	echo "==> PASS: kantoku require-fresh-branch: $1"
	exit 0
}
fail() {
	echo "==> FAIL: kantoku require-fresh-branch: $1" >&2
	exit 1
}

# First, so the documented escape hatch still works where git can reach nothing.
case "$(printf '%s' "${KANTOKU_BRANCH_FRESHNESS:-on}" | tr '[:upper:]' '[:lower:]')" in
no | off | 0 | false)
	pass "disabled via KANTOKU_BRANCH_FRESHNESS — branch freshness was NOT checked"
	;;
esac

command -v git >/dev/null 2>&1 || fail "git is required but was not found on PATH"

# Gate commands run with cwd = the consuming repo (or a subdirectory when the
# command sets `cwd`), so anchor on the enclosing work tree.
ROOT_DIR="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "not inside a git work tree"
cd "$ROOT_DIR"

# A gate must never block on a credential prompt: that burns the phase's whole
# timeout with no diagnosis. Make git fail fast instead of waiting for input.
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=10}"

# Checked before detached HEAD, because an interrupted rebase detaches HEAD too
# and "finish or abort it" is the actionable message. `git rev-parse --git-path`
# rather than a literal .git/… so this holds in a worktree, where .git is a file.
for marker in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
	[ -e "$(git rev-parse --git-path "$marker")" ] || continue
	case "$marker" in
	rebase-*) op="rebase" ;;
	MERGE_HEAD) op="merge" ;;
	CHERRY_PICK_HEAD) op="cherry-pick" ;;
	*) op="revert" ;;
	esac
	cat >&2 <<EOF

    Finish it or abort it, then submit this phase again:

      git status              # shows what is unresolved
      git $op --continue
      git $op --abort         # to back out instead

EOF
	fail "a $op is already in progress — the branch cannot be judged mid-operation"
done

BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
if [ -z "$BRANCH" ] || [ "$BRANCH" = "HEAD" ]; then
	cat >&2 <<EOF

    Check out the branch this work belongs on, then submit this phase again:

      git checkout <branch>

EOF
	fail "HEAD is detached — there is no branch to keep up to date"
fi

[ -n "$(git remote)" ] ||
	pass "no git remote is configured — there is no upstream to be stale against, so freshness was NOT checked"
REMOTE="${KANTOKU_FRESHNESS_REMOTE:-origin}"

# Base branch: explicit argument, else the remote's HEAD symref (set by clone and
# by `git remote set-head`), else ask the remote.
BASE="${1:-}"
if [ -z "$BASE" ]; then
	head_ref="$(git symbolic-ref --quiet "refs/remotes/$REMOTE/HEAD" || true)"
	BASE="${head_ref#refs/remotes/$REMOTE/}"
fi
[ -n "$BASE" ] ||
	BASE="$(git remote show "$REMOTE" 2>/dev/null | sed -n 's/.*HEAD branch: //p' | head -n 1 || true)"
[ -n "$BASE" ] && [ "$BASE" != "(unknown)" ] ||
	fail "could not determine the default branch of '$REMOTE' — set it with 'git remote set-head $REMOTE --auto', or name it in the gate command"

[ "$BRANCH" != "$BASE" ] ||
	pass "on the default branch ($BASE) itself — there is nothing to rebase onto, so freshness was NOT checked"

# Resolved inputs first, so the gate log alone explains the verdict.
HEAD_SHA="$(git rev-parse --short HEAD)"
echo "    remote:  $REMOTE"
echo "    base:    $BASE"
echo "    branch:  $BRANCH ($HEAD_SHA)"

# An explicit refspec, not the `git fetch origin main` shorthand: this guarantees
# the remote-tracking ref is updated, so the comparison cannot read a stale ref
# and wrongly report a behind branch as fresh.
BASE_REF="refs/remotes/$REMOTE/$BASE"
if ! FETCH_OUT="$(git fetch --quiet "$REMOTE" "+refs/heads/$BASE:$BASE_REF" 2>&1)"; then
	printf '%s\n' "$FETCH_OUT" | tail -n 5 >&2
	cat >&2 <<EOF

    A gate that cannot check the branch does not report green. If this
    environment has no access to the remote on purpose, disable the check:

      KANTOKU_BRANCH_FRESHNESS=off

EOF
	fail "could not fetch '$BASE' from '$REMOTE' — freshness cannot be verified"
fi

BASE_SHA="$(git rev-parse --short "$BASE_REF")"
echo "    fetched: $REMOTE/$BASE ($BASE_SHA)"

if git merge-base --is-ancestor "$BASE_REF" HEAD; then
	pass "'$BRANCH' ($HEAD_SHA) already contains $REMOTE/$BASE ($BASE_SHA) — up to date"
fi

BEHIND="$(git rev-list --count "HEAD..$BASE_REF")"

# Tracked changes only. Untracked files do not normally block a rebase, and
# treating build output or scratch files as blocking would be a false failure.
DIRTY="$(git status --porcelain --untracked-files=no)"

cat >&2 <<EOF

    branch $BRANCH is $BEHIND commit(s) behind $REMOTE/$BASE.
    HEAD    $HEAD_SHA  $BRANCH
    base    $BASE_SHA  $REMOTE/$BASE (just fetched)
EOF

if [ -n "$DIRTY" ]; then
	cat >&2 <<EOF

    Uncommitted changes to tracked files would block the rebase, so stash them
    first and restore them afterwards:

      git stash push
      git rebase $REMOTE/$BASE
      git stash pop

$(printf '%s\n' "$DIRTY" | sed 's/^/      /')
EOF
else
	cat >&2 <<EOF

    Rebase onto the updated default branch:

      git rebase $REMOTE/$BASE
EOF
fi

cat >&2 <<EOF

    If the rebase stops on a conflict, resolve the files git status lists:

      git status              # the conflicted paths
      git add <resolved files>
      git rebase --continue

    Then re-run this phase's verification commands and submit the phase again.
    Do not commit or push anything else — that is the commit-push approval's job.

EOF

fail "'$BRANCH' is $BEHIND commit(s) behind $REMOTE/$BASE — rebase required"
