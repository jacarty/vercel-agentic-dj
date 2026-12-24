# Dependency maintenance

Dependency updates in this repository are raised, checked, tested and merged with nobody in the loop. Nothing merges unless its tests pass. This page says how it runs and where a person is needed.

The settings are in `.github/maintenance/policy.yml`.

## What happens to an update

| Stage | What does it | What it guarantees |
|---|---|---|
| Find | Dependabot, every night for the app (`.github/dependabot.yml`) | A version update is not offered until its release is 3 days old. A security update is offered at once, and the gate makes it wait |
| Check | `maintenance-gate` runs the fixed rules (`.github/scripts/dependency-policy.sh`) | Only a small, ordinary update goes further |
| Test | The gate waits for Vercel's preview of the update and runs the smoke tests on it. `ci` runs lint, the type check, the unit tests and a build | Nothing merges untested |
| Merge | GitHub's auto-merge, switched on by `dependabot-automerge.yml` | Only when the branch really requires the gate and `ci` |
| After | `smoke-production.yml` tests the live site after each deployment and once a day | A failure freezes releases and offers a revert |

## The smoke tests

Two checks, on every preview and on the live site:

1. The home page loads, with its title and the brief box.
2. **A guest builds a four-track show.** This is a real build: the agent plans, searches Spotify and finalises. It is the check that catches a broken agent while the page still loads. Each run costs a brief classification and one short agent build. It runs on every update's preview, after every production deployment and once a day, and a failed run is tried once more.

Sign-in is not tested. Spotify sign-in needs a real account in a browser.

## What never merges by itself

- A major version, or a new 0.x version, while `review.release` in the policy is `false`. These are reviewed (below).
- An update that changes anything but the dependency files the policy lists: `dj-app/package.json` and `dj-app/package-lock.json`, and the smoke tests' own in `tests/smoke/`. Updates to GitHub Actions are always held.
- An update Dependabot does not describe, or one that anyone else has pushed to.
- A security update whose pull request is less than 3 days old. It waits, and a daily job looks again.
- Any update that Claude has fixed.

A small update to the smoke tests' own Playwright does merge by itself, but it is tested differently from other updates. The preview tests always run the default branch's copy of the tests, so they run the Playwright already merged. The new one is installed and run by `maintenance-ci`, against the pipeline's stand-in site and with no secrets. It first meets the real sites after it merges.

## A major or new 0.x version: reviewed, fixed if need be, then yours

Below version 1.0 a package may break things in a minor release, so a new 0.x version is treated like a major one. Either is sound but risky. This is what happens to one:

1. **It is tested like any update**, on its preview, including the real show build.
2. **The gate holds it.** `maintenance-gate` goes red, with a `needs-review` job saying which version step and why. Red here means "held", not "broken".
3. **Claude assesses it** (`dependency-review.yml`) and comments on the pull request: what changed, whether a breaking change touches anything this repository uses, and one of two recommendations. There is no "not sure": what Claude cannot confirm is safe counts as do not merge.

| Recommendation | What happens next |
|---|---|
| Looks safe to merge | Held for you to merge. With `review.release: true` in the policy, and passing tests, it is released instead (below). |
| Do not merge | The fix loop asks Claude to fix what the assessment named, though the tests passed. A fixed commit is tested and assessed again. If Claude finds nothing it can fix, it says so and the update is left for you. |

If its tests fail, the fix loop runs as it does for any update.

One package in a group is enough: a group of nine updates with one new 0.x version is treated as a whole.

**What Claude is given.** The update's diff and release notes, the smoke test result, this repository's own CI result (with the end of the log of anything that failed), and, when the policy's `review.install` command succeeds, the update's packages, so it can read how they use each other. That command must not run the packages' install scripts; here it is `npm ci --ignore-scripts`.

**How it decides.** It weighs the evidence; it is not asked for proof. A development-only dependency that nothing here imports and that is not in what is deployed, with CI, the build and the smoke tests all green, is "looks safe". If CI or the smoke tests did not run or did not finish, it is "do not merge". "Do not merge" is for a breaking change it can point to, or a failed check.

The repository's own Claude settings and hooks (`.claude/`) are left out of these runs, so nothing of the update's can run through a hook.

**What Claude can do.** Assessing, it can read and search the repository and nothing else. Fixing, it can also edit files under the policy's `repair.paths` and commit them. It cannot run commands or use the network, and it is kept from the runner's secrets. Fixes share the policy's `max_attempts` for one update.

**An update Claude has fixed is always yours to merge**, whatever the policy says.

### Releasing without you: `review.release`

`review.release` in the policy is `false`: every major or new 0.x version waits for you to merge it. Set it to `true` and one that passed its preview tests, and whose assessment says it looks safe, merges by itself. The review step runs the gate again; the gate's `needs-review` job passes only when it finds the review step's own note for that exact commit. The freeze and the 3-day wait for security updates still apply.

Know what that removes. Claude reads release notes written by the package's maintainers. With `release: true`, nobody reads a major version between Claude's "looks safe" and production. What remains is Dependabot's 3-day cool-down, the preview tests and Claude's judgement. It needs a website: with no preview tests, nothing is released this way.

An update held for review is not tested again each day. To have it tested and assessed afresh, comment `@dependabot recreate`.

To switch the assessment off, remove the `review` block from the policy. Such updates are then tested and held, with no comment. One that fails its tests is still given to the fix loop.

## The freeze

While an issue labelled `freeze-updates` is open, nothing merges. The production test opens one when the live site fails. Open one yourself to stop everything; close it to carry on.

If the live site fails straight after a Dependabot update, a pull request reverting it is opened for you to merge. Nothing is reverted for you.

## The fix loop

When an update fails its preview tests, Claude is asked for a fix (`dependency-repair.yml`). It may edit existing files under `dj-app/app`, `agent`, `components` and `lib`, but not tests or hidden files. It has no shell and no network, and gets two attempts. Auto-merge is switched off first and stays off: read the fix and merge it yourself. Comment `@claude` on the pull request to ask again; only the repository's owner can, and it counts as an attempt.

When a preview fails to build, the smoke tests never run. The fix loop then starts only if `ci` failed on the same commit, and works from its log. A build failure that `ci` does not show is for a person.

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
- **The pipeline tests itself.** `maintenance-ci` runs `tests/maintenance` and lints the workflows whenever a pull request changes `.github/`, `tests/maintenance/` or `tests/smoke/`. When you change a workflow, change its test with it.
- **The preview address.** The policy's `project` is `dj`, the start of Vercel's preview addresses, not the Vercel project's name (`dj-app`).

## To switch it all off

Open a `freeze-updates` issue and leave it open: updates are still raised and tested, but none merges. To stop app updates being raised at all, remove the npm entry for `/dj-app` from `.github/dependabot.yml`. The production test (`smoke-production.yml`) keeps running either way; disable that workflow to stop it.
