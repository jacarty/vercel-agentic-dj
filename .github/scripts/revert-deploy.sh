#!/usr/bin/env bash
# Reverts a Dependabot update on the default branch after its production
# deployment failed the smoke tests. Whatever deploys from that branch then
# redeploys the previous code, so this works the same on any host.
#
# The revert is a pull request that this script opens and the repository
# owner merges. A workflow cannot merge it: the default branch requires the
# maintenance gate, and GitHub starts no pull-request checks for a pull
# request that a workflow opened. Opening one needs the repo setting "Allow
# GitHub Actions to create and approve pull requests".
#
# Only the newest commit on the branch is reverted. If the branch has moved
# on, the live site may already be serving a later commit, and the failure
# may belong to that one: its own deployment is tested in turn.
#
# Only Dependabot's commits are reverted: anyone else's failed deploy is left
# for them, with the freeze-updates issue. Reports what it did as a comment on that
# issue. Exits non-zero only when a revert was due and couldn't be made.
#
# Needs: SHA (the deployed commit), BRANCH, GITHUB_REPOSITORY, GH_TOKEN (with
# contents and pull-requests write), and a checkout with full history and push
# access. ISSUE is optional. REASON is "build" when the deployment never went
# live; anything else means it went live and failed its tests.
set -euo pipefail

SHA="${SHA:?}"
BRANCH="${BRANCH:?}"
REPO="${GITHUB_REPOSITORY:?}"
short="${SHA:0:7}"
if [ "${REASON:-tests}" = build ]; then
  why="failed to build"
  still="The live site is on the version before it, but $BRANCH still cannot be deployed"
  until="Until then $BRANCH cannot be deployed; the live site stays on the version before this update."
else
  why="failed the smoke tests"
  still="The broken deployment may still be live"
  until="The broken deployment is live until then."
fi

say() {
  echo "$1"
  if [ -n "${ISSUE:-}" ]; then
    gh issue comment "$ISSUE" --repo "$REPO" --body "$1" >/dev/null || echo "::warning::Couldn't comment on issue #$ISSUE."
  fi
}

# Dependabot's own commit: authored by it, and committed and signed by GitHub
# (the merge GitHub makes for an update is too).
info=$(gh api "repos/$REPO/commits/$SHA" --jq '"\(.author.login // "") \(.committer.login // "") \(.commit.verification.verified)"')
author="${info%% *}"
if [ "$info" != "dependabot[bot] web-flow true" ]; then
  say "**Not reverted.** \`$short\` isn't a Dependabot update (author: ${author:-unknown}), so it's left for you: fix it, or revert it by hand."
  exit 0
fi

git fetch --quiet origin "$BRANCH"
git checkout --quiet --detach "origin/$BRANCH"

if ! git merge-base --is-ancestor "$SHA" HEAD; then
  say "**Not reverted.** \`$short\` isn't on \`$BRANCH\`."
  exit 0
fi
if [ "$(git rev-parse HEAD)" != "$(git rev-parse "$SHA^{commit}")" ]; then
  say "**Not reverted.** \`$BRANCH\` has moved on since \`$short\` was deployed, so this failure may belong to a later commit. That commit's own deployment is tested in turn."
  exit 0
fi
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"

mainline=()
if [ "$(git rev-list --parents -n 1 "$SHA" | wc -w)" -gt 2 ]; then mainline=(-m 1); fi

if ! git revert --no-edit ${mainline[@]+"${mainline[@]}"} "$SHA"; then
  git revert --abort 2>/dev/null || true
  say "**Automatic revert failed.** \`$short\` doesn't revert cleanly on \`$BRANCH\` (later commits changed the same lines). $still: revert it by hand."
  exit 1
fi

# A branch of its own, named after the commit, so a repeat run reuses it.
revert_branch="revert/${SHA:0:12}"
title=$(git log -1 --format=%s)
if ! git push --quiet --force origin "HEAD:refs/heads/$revert_branch"; then
  say "**Automatic revert failed.** The revert of \`$short\` couldn't be pushed to \`$revert_branch\`. $still: revert it by hand."
  exit 1
fi

pr=$(gh pr list --repo "$REPO" --head "$revert_branch" --author 'app/github-actions' --state open --json number --jq '.[0].number // empty') || pr=""
if [ -z "$pr" ]; then
  if ! url=$(gh pr create --repo "$REPO" --base "$BRANCH" --head "$revert_branch" --title "$title" \
    --body "Automatic revert of \`$short\`: its production deployment $why.${ISSUE:+ See #$ISSUE.}"); then
    say "**Automatic revert failed.** The revert of \`$short\` is on branch \`$revert_branch\`, but a pull request couldn't be opened for it (the repo setting \"Allow GitHub Actions to create and approve pull requests\" must be on). $still: open and merge that pull request by hand."
    exit 1
  fi
  pr=${url##*/}
fi

say "**Revert ready: merge pull request #$pr.** It reverts \`$short\` on \`$BRANCH\`, and merging it redeploys the previous code. $until A workflow cannot merge it for you: tick \"Merge without waiting for requirements to be met\" and merge. Dependabot will offer this update again, so before closing this issue, fix what broke or tell Dependabot to ignore the version."
