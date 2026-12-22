# Dependency maintenance

Dependency updates in this repository are raised, checked, tested and merged with nobody in the loop. Nothing merges unless its tests pass. This page says how it runs and where a person is needed.

The settings are in `.github/maintenance/policy.yml`.

## What happens to an update

| Stage | What does it | What it guarantees |
|---|---|---|
| Find | Dependabot, every night for the app (`.github/dependabot.yml`) | A version update is not offered until its release is 3 days old. A security update is offered at once, and the gate makes it wait |
| Check | `maintenance-gate` runs the fixed rules (`.github/scripts/dependency-policy.sh`) | Only a small, ordinary update goes further |
| Test | The gate waits for Vercel's preview of the update and runs the smoke tests on it. `ci` runs lint, the type check and the unit tests | Nothing merges untested |
| Merge | GitHub's auto-merge, switched on by `dependabot-automerge.yml` | Only when the branch really requires the gate and `ci` |
| After | `smoke-production.yml` tests the live site after each deployment and once a day | A failure freezes releases and offers a revert |

## The smoke tests

Two checks, on every preview and on the live site:

1. The home page loads, with its title and the brief box.
2. **A guest builds a four-track show.** This is a real build: the agent plans, searches Spotify and finalises. It is the check that catches a broken agent while the page still loads. Each run costs a brief classification and one short agent build. It runs on every update's preview, after every production deployment and once a day, and a failed run is tried once more.

Sign-in is not tested. Spotify sign-in needs a real account in a browser.

## What never merges by itself

- A major version, or a new 0.x version. These are reviewed (below).
- An update that changes anything but `dj-app/package.json` and `dj-app/package-lock.json`. Updates to GitHub Actions and to the smoke tests' own packages are always held.
- An update Dependabot does not describe, or one that anyone else has pushed to.
- A security update whose pull request is less than 3 days old. It waits, and a daily job looks again.
- Any update that Claude has fixed.

## A major or new 0.x version: reviewed, then yours

Below version 1.0 a package may break things in a minor release, so a new 0.x version is treated like a major one. Either is sound but risky, so it is not merged for you. Three things happen:

1. **It is tested like any update**, on its preview, including the real show build.
2. **The gate then holds it.** `maintenance-gate` goes red, with a `needs-review` job saying which version step and why. Red here means "held for you", not "broken".
3. **Claude assesses it** (`dependency-review.yml`) and comments on the pull request: what changed, whether a breaking change touches anything this repository uses, and one of three recommendations: looks safe to merge, look closer, or do not merge.

The assessment is advice. Claude can read and search the repository and nothing else: it cannot edit, commit, run commands or use the network, and its job holds no token that can write.

The fix loop does not run on these updates. If one fails its tests, the assessment says so and includes the end of the failed log; whether to fix it is yours. Passing tests and a "looks safe" are evidence, not proof, so read what it flags. Then merge the pull request yourself, or close it.

One package in a group is enough: a group of nine updates with one new 0.x version is reviewed as a whole.

An update held for review is not tested again each day. To have it tested and assessed afresh, comment `@dependabot recreate`.

To switch the assessment off, remove the `review` block from the policy. Such updates are then tested and held, with no comment.

## The freeze

While an issue labelled `freeze-updates` is open, nothing merges. The production test opens one when the live site fails. Open one yourself to stop everything; close it to carry on.

If the live site fails straight after a Dependabot update, a pull request reverting it is opened for you to merge. Nothing is reverted for you.

## The fix loop

When an update fails its preview tests, Claude is asked for a fix (`dependency-repair.yml`). It may edit existing files under `dj-app/app`, `agent`, `components` and `lib`, but not tests or hidden files. It has no shell and no network, and gets two attempts. Auto-merge is switched off first and stays off: read the fix and merge it yourself. Comment `@claude` on the pull request to ask again; only the repository's owner can, and it counts as an attempt.

It does not start when a preview fails to build. A build failure is for a person.

To switch it off, remove the `repair` block from the policy.

## Secrets and settings

| What | Where | Why |
|---|---|---|
| `VERCEL_AUTOMATION_BYPASS_SECRET` | Actions secret and Dependabot secret | Lets the tests reach a protected preview. It is Vercel's Protection Bypass for Automation token, which must stay enabled on the project |
| `CLAUDE_CODE_OAUTH_TOKEN` | Actions secret | The fix loop and the review step |
| An Actions policy that allows the `pull_request_target` event for `maintenance-gate.yml` and `dependabot-automerge.yml`, for `dependabot[bot]` and repository admins | Settings, Actions, Policies | GitHub blocks that event in public repositories by default. Without the policy the gate and auto-merge fail at startup. Both workflows are safe to allow: they run from `main` and never run anything from a pull request |
| Allow auto-merge; Actions may create and approve pull requests | Repository settings (`apply-repo-defaults.sh` asks) | Auto-merge, and opening the revert pull request |
| `ci`, `maintenance-gate`, `maintenance-ci` required | `main-protection` ruleset | Auto-merge is switched on only if the branch requires `ci` and `maintenance-gate`. `maintenance-ci` guards changes to the pipeline itself |

## Things to know

- **Never click "Update branch" on a Dependabot pull request.** The gate then sees a commit that is not Dependabot's and holds it. Comment `@dependabot rebase` instead.
- **The pipeline tests itself.** `maintenance-ci` runs `tests/maintenance` and lints the workflows whenever a pull request changes `.github/` or `tests/maintenance/`. When you change a workflow, change its test with it.
- **The preview address.** The policy's `project` is `dj`, the start of Vercel's preview addresses, not the Vercel project's name (`dj-app`).

## To switch it all off

Open a `freeze-updates` issue and leave it open: updates are still raised and tested, but none merges. To stop app updates being raised at all, remove the npm entry for `/dj-app` from `.github/dependabot.yml`. The production test (`smoke-production.yml`) keeps running either way; disable that workflow to stop it.
