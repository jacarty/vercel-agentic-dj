#!/usr/bin/env bash
# Fixed rules for a Dependabot pull request. No AI and no network: it reads
# git only, and never runs anything from the pull request.
#
# The update passes only if every changed path is listed, exactly, in
# ALLOWED_FILES (the manifests from maintenance/policy.yml, one per line),
# each one is still an ordinary text file, and no dependency moves to a
# breaking version: a new major, or below 1.0 a new minor. One that does is
# not held outright: it "needs review", which the gate tests and then leaves
# for a person, and this script still exits 0. The kind of update is read from
# what Dependabot writes in its own commits, so no lockfile is read and any
# language works. Anything else is held for a person: a source file, anything
# under .github, a manifest in another folder, a deleted manifest, a symlink,
# a submodule, an executable or a binary file, or an update Dependabot does
# not describe.
#
# An update may also carry fixes: commits that Claude added after Dependabot's
# own, when the update failed its tests. UPDATE_SHA is then Dependabot's last
# commit. The rules above apply up to it, and the fix rules to what follows:
# a fix may only change existing ordinary files on the paths in REPAIR_PATHS
# (repair.paths from the policy; a * also crosses a /). It may never add,
# delete or rename a file, touch a dependency file, anything under .github, a
# hidden file or folder or a test, and it has a size limit.
#
# Needs: PR_DIR (a full-history checkout of the pull request's head), BASE_SHA,
# HEAD_SHA, ALLOWED_FILES (written by the workflow from the default branch's
# policy, never from PR_DIR). Optional: UPDATE_SHA, and with it REPAIR_PATHS
# (a file, one pattern per line) and MAX_FIX_BYTES.
#
# Exit status: 0 the update follows the rules or needs review (it then writes
# `review` to GITHUB_OUTPUT), 1 it is held, 2 the check itself could not run.
set -euo pipefail

PR_DIR="${PR_DIR:?}"
BASE_SHA="${BASE_SHA:?}"
HEAD_SHA="${HEAD_SHA:?}"
ALLOWED="${ALLOWED_FILES:?}"
# Where Dependabot's own commits end. Without fixes, that is the head.
UPDATE="${UPDATE_SHA:-$HEAD_SHA}"
MAX_FIX_BYTES="${MAX_FIX_BYTES:-20000}"

report() {
  echo "$1"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "$1" >> "$GITHUB_STEP_SUMMARY"; fi
}
broken() {
  report "**Could not check this update.** $1"
  exit 2
}
hold() {
  report "**Held for a person.** $1"
  exit 1
}
# A reason this update needs a person to judge it, though it is otherwise
# sound: it is Dependabot's own, and changes only what an update may. Unlike a
# hold, the check goes on, so the update is still tested, and it is assessed.
reasons=""
review() { reasons="$reasons$1"$'\n'; }

[ -s "$ALLOWED" ] || broken "The list of dependency files ($ALLOWED) is missing or empty."
pr() { git -C "$PR_DIR" "$@"; }
[ "$(pr rev-parse HEAD 2>/dev/null)" = "$HEAD_SHA" ] || broken "The checkout is not at the pull request's head commit."
pr cat-file -e "$BASE_SHA^{commit}" 2>/dev/null || broken "The base commit is not in the checkout."
pr cat-file -e "$UPDATE^{commit}" 2>/dev/null || broken "The update's last commit is not in the checkout."
pr merge-base --is-ancestor "$UPDATE" "$HEAD_SHA" || broken "The update's last commit is not part of this pull request."

# From the point the branch left the base, so later commits on the base branch
# are not counted as part of the update.
range="$BASE_SHA...$UPDATE"
diff_range() {
  pr -c core.quotePath=true diff --no-ext-diff --no-textconv --no-renames "$@" "$range"
}

# --no-renames lists a renamed file under both its old and its new path.
files=$(diff_range --name-only)
[ -n "$files" ] || hold "The pull request changes no files."

unexpected=0
while IFS= read -r path; do
  case "$path" in
    .github/*) hold "It changes files under .github, which a person must review." ;;
  esac
  # The whole path must be listed: a manifest in another folder is another file.
  if ! grep -qxF -- "$path" "$ALLOWED"; then
    unexpected=$((unexpected + 1))
    echo "Not a listed dependency file: $path"
  fi
done <<< "$files"
if [ "$unexpected" -gt 0 ]; then
  hold "It changes $unexpected file(s) that are not listed dependency manifests or lockfiles."
fi

# A listed name must still be an ordinary file, and an update never deletes
# one. Modes: 100644 is an ordinary file, 000000 means absent.
if diff_range --raw | awk '{ if (($1 != ":100644" && $1 != ":000000") || $2 != "100644") bad = 1 } END { exit bad ? 0 : 1 }'; then
  hold "It deletes a dependency file, or replaces one with a symlink, submodule or executable."
fi
if diff_range --numstat | awk -F'\t' '$1 == "-" && $2 == "-" { bad = 1 } END { exit bad ? 0 : 1 }'; then
  hold "It changes a binary file."
fi

# What kind of update it is, from what Dependabot says in its own commits
# (the gate has already checked those commits are Dependabot's, signed). No
# lockfile is read, so this works for any language.
#   Held:          an update whose kind cannot be told: no details, no label
#                  and no "from X to Y" for a dependency, or a version that
#                  is not plain x.y.z.
#   Needs review:  a major version, or a new 0.x version, which can break like
#                  a major one. It is tested and assessed, and a person merges.
#   Passes:        every dependency moves by a minor or patch step.
# To be stricter for your language, read your lockfile here.
merge_base=$(pr merge-base "$BASE_SHA" "$UPDATE") || broken "The update and its base share no history."
messages=$(pr log --format=%B "$merge_base..$UPDATE")
named=$(grep -c '^- dependency-name:' <<< "$messages" || true)
[ "$named" != 0 ] || hold "Dependabot's update details are missing from its commits, so this update cannot be classified."
if grep -Eq '^[[:space:]]+update-type: version-update:semver-major[[:space:]]*$' <<< "$messages"; then
  review "It is a major version update."
fi
# How many dependencies carry a label at all. A major one is labelled too: it
# is for review, above, not something Dependabot left undescribed.
labelled=$(grep -Ec '^[[:space:]]+update-type: version-update:semver-(major|minor|patch)[[:space:]]*$' <<< "$messages" || true)
# Every "from X to Y", whatever X and Y are: one that is not a plain version
# (a commit, a tag with a suffix) is then held below, not passed over.
steps=$(grep -oE 'from [^[:space:]]+ to [^[:space:]]+' <<< "$messages" | sed -E 's/\.$//' | sort -u || true)
security=false
if [ "$labelled" != "$named" ]; then
  security=true
  # With no label to go on, every dependency must have its own step to read.
  if [ -z "$steps" ] || [ "$(grep -c . <<< "$steps")" -lt "$named" ]; then
    hold "Dependabot does not say what kind of update this is for every dependency, so it cannot be classified."
  fi
fi
# A security update raised through a group may carry labels like any other.
# Dependabot names the group in its commit, so a group whose name ends in
# "security" (as in the example dependabot.yml) marks one too.
if grep -Eq '^[[:space:]]+dependency-group: .*security[[:space:]]*$' <<< "$messages"; then security=true; fi
# A labelled minor update of a 0.x dependency, caught here because some
# updates (a widened requirement) carry no "from X to Y" to read below.
if awk '/^- dependency-name:/ { version = "" }
        /^[[:space:]]+dependency-version:/ { version = $2 }
        /^[[:space:]]+update-type: version-update:semver-minor/ { if (version ~ /^"?v?0\./) found = 1 }
        END { exit found ? 0 : 1 }' <<< "$messages"; then
  review "It moves a dependency to a new 0.x version, which can break like a major one."
fi
while read -r _ old _ new; do
  [ -n "$old" ] || continue
  old=${old#\`}; old=${old%\`}; new=${new#\`}; new=${new%\`}
  old=${old#v}; new=${new#v}
  # Plain x.y.z only: a pre-release or build suffix is held.
  if ! [[ "$old" =~ ^([0-9]+)\.([0-9]+)\.[0-9]+$ ]]; then hold "The version $old could not be read."; fi
  old_major="${BASH_REMATCH[1]}"; old_minor="${BASH_REMATCH[2]}"
  if ! [[ "$new" =~ ^([0-9]+)\.([0-9]+)\.[0-9]+$ ]]; then hold "The version $new could not be read."; fi
  if [ "$old_major" != "${BASH_REMATCH[1]}" ]; then
    review "It moves a dependency to a new major version ($old to $new)."
  fi
  if [ "$old_major" = 0 ] && [ "$old_minor" != "${BASH_REMATCH[2]}" ]; then
    review "It moves a dependency to a new 0.x version ($old to $new), which can break like a major one."
  fi
  echo "$old to $new"
done <<< "$steps"

# A security update skips Dependabot's cool-down, so the gate makes it wait.
if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "security=$security" >> "$GITHUB_OUTPUT"; fi

reasons=$(sed '/^$/d' <<< "$reasons" | sort -u)
if [ -n "$reasons" ]; then
  report "**Needs review.** The update is Dependabot's own and changes only listed dependency files, but a person decides whether to merge it: $(tr '\n' ' ' <<< "$reasons")"
  # Handed to the gate, which tests the update and then holds it for a person.
  # The gate merges nothing without the word "pass", so a verdict that goes
  # missing on the way holds the update.
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    mark="end-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    { echo "verdict=review"; echo "review<<$mark"; echo "$reasons"; echo "$mark"; } >> "$GITHUB_OUTPUT"
  fi
else
  report "**Passed.** No dependency moves to a breaking version, and the update changes only listed dependency files: $(echo "$files" | tr '\n' ' ')"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "verdict=pass" >> "$GITHUB_OUTPUT"; fi
fi

# The fixes, if any: every commit after Dependabot's last.
[ "$UPDATE" != "$HEAD_SHA" ] || exit 0

REPAIR="${REPAIR_PATHS:-}"
if [ -z "$REPAIR" ] || [ ! -s "$REPAIR" ]; then
  hold "It carries a fix, but the policy lists no paths a fix may change (repair.paths)."
fi
# A pattern must start with a named folder, so none can match everything.
while IFS= read -r pattern; do
  if ! [[ "$pattern" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/[A-Za-z0-9._/*-]*$ ]] || [[ "$pattern" == *..* ]]; then
    broken "The policy's repair.paths has a pattern this check cannot use: $pattern"
  fi
done < "$REPAIR"
fixable() {
  local pattern
  while IFS= read -r pattern; do
    # shellcheck disable=SC2053 # the pattern is meant to be matched as one
    if [[ "$1" == $pattern ]]; then return 0; fi
  done < "$REPAIR"
  return 1
}

fixes=$(pr rev-list --reverse "$UPDATE..$HEAD_SHA")
[ -z "$(pr rev-list --merges "$UPDATE..$HEAD_SHA")" ] || hold "The fix contains a merge commit."
# Each commit by itself, so a file cannot be added in one and removed in the next.
for fix in $fixes; do
  while IFS=$'\t' read -r meta path; do
    [ -n "$meta" ] || continue
    read -r old_mode new_mode _ _ status <<< "$meta"
    if [ "$status" != M ] || [ "$old_mode" != ":100644" ] || [ "$new_mode" != "100644" ]; then
      hold "The fix adds, deletes or renames a file, or changes what kind of file it is: $path"
    fi
    case "/$path" in
      /.github/*) hold "The fix changes files under .github: $path" ;;
      */.*) hold "The fix changes a hidden file or folder: $path" ;;
      */test/* | */tests/* | */__tests__/* | *.test.* | *.spec.*) hold "The fix changes a test: $path" ;;
          esac
    if grep -qxF -- "$path" "$ALLOWED"; then hold "The fix changes a dependency file: $path"; fi
    fixable "$path" || hold "The fix changes a file outside the paths a fix may change: $path"
  done < <(pr -c core.quotePath=true diff --no-ext-diff --no-textconv --no-renames --raw "$fix^" "$fix")
  if pr diff --no-ext-diff --no-textconv --no-renames --numstat "$fix^" "$fix" | awk -F'\t' '$1 == "-" && $2 == "-" { bad = 1 } END { exit bad ? 0 : 1 }'; then
    hold "The fix changes a binary file."
  fi
  # Each commit has the size limit too, so a large change cannot pass by
  # being mostly undone in the next commit.
  size=$(pr diff --no-ext-diff --no-textconv --no-renames "$fix^" "$fix" | wc -c | tr -d ' ')
  [ "$size" -le "$MAX_FIX_BYTES" ] || hold "One commit of the fix is $size bytes, more than the $MAX_FIX_BYTES allowed."
done
size=$(pr diff --no-ext-diff --no-textconv --no-renames "$UPDATE" "$HEAD_SHA" | wc -c | tr -d ' ')
[ "$size" -le "$MAX_FIX_BYTES" ] || hold "The fix is $size bytes, more than the $MAX_FIX_BYTES allowed."
echo "Fix: $(wc -w <<< "$fixes" | tr -d ' ') commit(s), $size bytes, within the paths a fix may change."
