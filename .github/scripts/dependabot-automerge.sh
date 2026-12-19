#!/usr/bin/env bash
# Merge open Dependabot PRs that pass every gate:
#   1. Cool-off: the PR's latest commit is at least $COOLOFF_DAYS old. A
#      Dependabot rebase or a move to a newer version is a new commit, so the
#      clock restarts. Skipped only if the repo owner added `skip-cooloff`.
#   2. Every check run and commit status on the head commit has finished and
#      none failed (skipped / neutral are fine).
#   3. Every successful Vercel deployment of the head commit has a passing
#      `smoke` check (so a site that built but broke never merges), and there
#      is always at least one. If the deployments can't be read, no merge.
#   4. GitHub reports the PR as mergeable.
# Major versions never reach here: dependabot.yml ignores them.
# PRs that change .github/workflows can't be merged with GITHUB_TOKEN; they
# are reported and left for you.
set -euo pipefail

REPO="${GITHUB_REPOSITORY:?}"
OWNER="${GITHUB_REPOSITORY_OWNER:?}"
COOLOFF_DAYS="${COOLOFF_DAYS:-3}"
now=$(date -u +%s)

prs=$(gh api "repos/$REPO/pulls?state=open&per_page=100" \
  --jq '.[] | select(.user.login == "dependabot[bot]") | .number')

if [ -z "$prs" ]; then
  echo "No open Dependabot PRs."
  exit 0
fi

for n in $prs; do
  pr=$(gh api "repos/$REPO/pulls/$n")
  sha=$(jq -r .head.sha <<<"$pr")
  title=$(jq -r .title <<<"$pr")
  echo "::group::#$n $title"

  # 1. Cool-off
  committed=$(gh api "repos/$REPO/commits/$sha" --jq .commit.committer.date)
  age_hours=$(( (now - $(date -u -d "$committed" +%s)) / 3600 ))
  override=false
  if jq -e '.labels[] | select(.name == "skip-cooloff")' <<<"$pr" >/dev/null; then
    labeller=$(gh api "repos/$REPO/issues/$n/events?per_page=100" \
      --jq '[.[] | select(.event == "labeled" and .label.name == "skip-cooloff")] | last | .actor.login')
    if [ "$labeller" = "$OWNER" ]; then
      override=true
      echo "skip-cooloff added by $OWNER: cool-off waived."
    else
      echo "skip-cooloff was added by '$labeller', not $OWNER: ignored."
    fi
  fi
  if [ "$override" != true ] && [ "$age_hours" -lt $(( COOLOFF_DAYS * 24 )) ]; then
    echo "Waiting: latest commit is ${age_hours}h old, needs $(( COOLOFF_DAYS * 24 ))h."
    echo "::endgroup::"; continue
  fi

  # 2. Checks and statuses
  runs=$(gh api "repos/$REPO/commits/$sha/check-runs?per_page=100")
  pending=$(jq '[.check_runs[] | select(.status != "completed")] | length' <<<"$runs")
  failed=$(jq '[.check_runs[] | select(.status == "completed" and (.conclusion | IN("success","neutral","skipped") | not))] | length' <<<"$runs")
  status_state=$(gh api "repos/$REPO/commits/$sha/status" --jq 'if .total_count == 0 then "none" else .state end')
  if [ "$pending" -gt 0 ] || [ "$status_state" = "pending" ]; then
    echo "Waiting: checks still running."
    echo "::endgroup::"; continue
  fi
  if [ "$failed" -gt 0 ] || [ "$status_state" = "failure" ] || [ "$status_state" = "error" ]; then
    echo "Not merging: a check failed. The weekly task will look at it."
    echo "::endgroup::"; continue
  fi

  # 3. A passing smoke test for every successful deployment
  deployed=0
  in_progress=false
  lookup_failed=false
  if ! deployment_ids=$(gh api "repos/$REPO/deployments?sha=$sha&per_page=100" --jq '.[].id'); then
    lookup_failed=true
  fi
  for id in $deployment_ids; do
    if ! state=$(gh api "repos/$REPO/deployments/$id/statuses?per_page=1" --jq '.[0].state // ""'); then
      lookup_failed=true; break
    fi
    case "$state" in
      success) deployed=$((deployed + 1)) ;;
      pending|queued|in_progress) in_progress=true ;;
    esac
  done
  if [ "$lookup_failed" = true ]; then
    echo "Not merging: couldn't read this commit's deployments (fail closed)."
    echo "::endgroup::"; continue
  fi
  if [ "$in_progress" = true ]; then
    echo "Waiting: a deployment is still in progress."
    echo "::endgroup::"; continue
  fi
  # At least one passing smoke run is always required: PRs that deploy no
  # site (e.g. smoke-test dependency bumps) get one from smoke-daily.yml's
  # pull_request trigger.
  smoke_passed=$(jq '[.check_runs[] | select(.name == "smoke" and .conclusion == "success")] | length' <<<"$runs")
  needed=$(( deployed > 1 ? deployed : 1 ))
  if [ "$smoke_passed" -lt "$needed" ]; then
    echo "Not merging: needs $needed passing smoke run(s), has $smoke_passed."
    echo "::endgroup::"; continue
  fi

  # 4. Mergeable
  if [ "$(jq -r .mergeable <<<"$pr")" != "true" ]; then
    echo "Not merging: GitHub does not report the PR as mergeable."
    echo "::endgroup::"; continue
  fi

  if gh api -X PUT "repos/$REPO/pulls/$n/merge" -f merge_method=squash -f sha="$sha" >/dev/null; then
    echo "Merged."
  else
    echo "Merge refused (PRs that change workflows need a manual merge)."
  fi
  echo "::endgroup::"
done
