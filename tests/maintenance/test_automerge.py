"""When dependabot-automerge.yml switches GitHub's auto-merge on, and when it
switches it off, run from the workflow file itself.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance   (in the toolkit: -s patching/core/tests/maintenance)
"""

import os
import shutil
import unittest

from harness import FAIL, POLICY, GitHub, Pages, commit, load_yaml, request_failed, step

SWITCH = step("dependabot-automerge.yml", "automerge", "Switch auto-merge on or off")
CHECK = load_yaml(POLICY)["required_check"]

COMMITS = "api repos/o/r/pulls/7/commits"
FROZEN = "issue list --label freeze-updates --state open --json number"
RULES = "api repos/o/r/rules/branches/main"
STATE = "pr view 7 --json autoMergeRequest"
COMMENTS = "api repos/o/r/issues/7/comments"
ENABLE = "pr merge 7 --auto --squash --match-head-commit abc"
DISABLE = "pr merge 7 --disable-auto"
ACTIONS = 15368  # the GitHub Actions app: the only one whose check counts


def update(kind="minor"):
    """A Dependabot commit message. Version updates say what kind they are;
    security updates do not."""
    label = f"  update-type: version-update:semver-{kind}\n" if kind else ""
    return f"chore(deps): bump x\n\n---\nupdated-dependencies:\n- dependency-name: x\n  dependency-version: 1.2.4\n{label}...\n"


def rules(context=CHECK, integration=ACTIONS, more=("ci",)):
    return [
        {"type": "pull_request", "parameters": {}},
        {"type": "required_status_checks",
         "parameters": {"required_status_checks": [{"context": name, "integration_id": integration}
                                                   for name in (context, *more)]}},
    ]


class AutoMerge(unittest.TestCase):
    def switch(self, action="opened", actor="dependabot[bot]", commits=None, base="main", frozen=((),),
               branch_rules=None, was_on=False, state=None, enable=None, disable=None, policy=None, comments=()):
        gh = self.gh = GitHub(self)
        gh.answer(COMMENTS, comments if comments is FAIL else list(comments))
        gh.answer(COMMITS, [commit(message=update())] if commits is None else commits)
        gh.answer(FROZEN, *[a if a is FAIL else list(a) for a in frozen])
        gh.answer(RULES, rules() if branch_rules is None else branch_rules)
        gh.answer(STATE, state or {"autoMergeRequest": {"mergeMethod": "SQUASH"} if was_on else None})
        gh.answer(ENABLE, enable or {})
        gh.answer(DISABLE, disable or {})
        # The step reads the policy from its checkout: a copy, so a test can change it.
        folder = os.path.join(gh.dir, ".github", "maintenance")
        os.makedirs(folder)
        if policy != "missing":
            shutil.copy(POLICY, folder)
        if policy == "release":
            path = os.path.join(folder, "policy.yml")
            with open(path) as f:
                text = f.read()
            self.assertIn("  release: false\n", text)
            with open(path, "w") as f:
                f.write(text.replace("  release: false\n", "  release: true\n"))
        if policy == "no check named":
            with open(os.path.join(folder, "policy.yml"), "a") as f:
                f.write('\nrequired_check: ""\n')
        if isinstance(policy, list):
            path = os.path.join(folder, "policy.yml")
            with open(path) as f:
                text = f.read()
            if "no host" in policy:
                # A repository with no website: the host block, a top-level key, is gone.
                text = "\n".join(line for line in text.split("\n\n") if not line.startswith("host:"))
                self.assertNotIn("\nhost:", text)
                policy = [name for name in policy if name != "no host"]
            self.assertIn("ci_checks:\n  - ci\n", text)
            text = text.replace("ci_checks:\n  - ci\n", "ci_checks: [" + ", ".join(policy) + "]\n")
            with open(path, "w") as f:
                f.write(text)
        status, out = gh.run(
            SWITCH, PR="7", ACTION=action, ACTOR=actor, HEAD_SHA="abc", BASE_REF=base, DEFAULT_BRANCH="main",
        )
        return status, out, gh.calls

    def assertOn(self, **case):
        status, out, calls = self.switch(**case)
        self.assertEqual(status, 0, out)
        self.assertIn(ENABLE, calls)
        self.assertNotIn(DISABLE, calls)
        self.assertIn("Auto-merge is on", out)

    def assertOff(self, reason, **case):
        """Refused: never switched on, and a clean exit."""
        status, out, calls = self.switch(**case)
        self.assertEqual(status, 0, out)
        self.assertIn(reason, out)
        self.assertNotIn(ENABLE, calls)
        return calls

    def test_a_dependabot_update_gets_auto_merge(self):
        self.assertOn()
        self.assertIn(COMMITS, self.gh.paginated)
        # The freeze is the last thing checked before switching on, and is checked again after.
        calls = self.gh.calls
        self.assertEqual(calls[calls.index(RULES) + 1:], [FROZEN, ENABLE, FROZEN])

    def test_minor_patch_and_unlabelled_updates_all_get_it(self):
        """Only a major is left for a person. A security update carries no label."""
        for kind in ("minor", "patch", ""):
            with self.subTest(kind=kind):
                self.assertOn(commits=[commit(message=update(kind))])

    def test_editing_the_title_does_not_strand_a_good_update(self):
        self.assertOn(action="edited", actor="someone")

    def test_dependabots_own_push_keeps_it(self):
        self.assertOn(action="synchronize")

    def test_a_push_by_someone_else_switches_it_off(self):
        calls = self.assertOff("someone other than Dependabot pushed", action="synchronize", actor="someone", was_on=True)
        self.assertIn(DISABLE, calls)

    def test_off_is_not_sent_when_it_was_never_on(self):
        calls = self.assertOff("someone other than Dependabot pushed", action="synchronize", actor="someone")
        self.assertNotIn(DISABLE, calls)

    def test_fails_when_its_state_cannot_be_read(self):
        """Not a clean exit: auto-merge may still be on."""
        status, out, calls = self.switch(action="synchronize", actor="someone", state=FAIL)
        request_failed(self, status, out)

    def test_fails_when_it_cannot_be_switched_off(self):
        status, out, calls = self.switch(action="synchronize", actor="someone", was_on=True, disable=FAIL)
        request_failed(self, status, out)

    def test_not_into_the_default_branch(self):
        self.assertOff("does not target main", base="release")

    def test_commits_that_are_not_dependabots_signed_commits(self):
        for bad in (commit(verified=False, message=update()), commit(committer="someone", message=update()),
                    commit(author="someone", message=update()), commit(author=None, message=update())):
            with self.subTest(commit=bad):
                self.assertOff("not every commit is a signed Dependabot commit", commits=[bad])

    def test_an_earlier_commit_by_a_person(self):
        """Every commit is checked, not only the newest, on every page."""
        earlier = commit("c1", author="someone", message="something else")
        self.assertOff("not every commit is a signed Dependabot commit", commits=[earlier, commit(message=update())])
        clean = commit("c0", message=update())
        self.assertOff("not every commit is a signed Dependabot commit", commits=Pages([[clean], [earlier, commit(message=update())]]))
        self.assertIn(COMMITS, self.gh.paginated)

    def test_head_moved_while_this_ran(self):
        self.assertOff("changed while this ran", commits=[commit("newer", message=update())])

    def test_no_commits(self):
        self.assertOff("could not be read", commits=[])

    def test_never_switched_on_when_the_commits_cannot_be_read(self):
        status, out, calls = self.switch(commits=FAIL)
        request_failed(self, status, out)
        self.assertNotIn(ENABLE, calls)

    def test_no_update_details_in_the_commit(self):
        self.assertOff("update details are missing", commits=[commit(message="chore: something else")])

    def test_an_update_claude_was_asked_to_fix_is_left_for_a_person(self):
        """From the fix loop's note on, before Claude's own commit arrives."""
        asked = [{"user": {"login": "github-actions[bot]"}, "body": "Asked.\n<!-- dependency-repair:attempt:abc -->"}]
        self.assertOff("Claude has been asked to fix it", comments=asked, was_on=True)

    def test_a_note_about_a_commit_dependabot_has_replaced_does_not_count(self):
        asked = [{"user": {"login": "github-actions[bot]"}, "body": "<!-- dependency-repair:attempt:0ddba11 -->"}]
        self.assertOn(comments=asked)

    def test_only_the_fix_loops_own_notes_count(self):
        asked = [{"user": {"login": "someone"}, "body": "<!-- dependency-repair:attempt:abc -->"}]
        self.assertOn(comments=asked)

    def test_off_when_the_comments_cannot_be_read(self):
        self.assertOff("comments could not be read", comments=FAIL)

    def test_a_major_update_is_left_for_a_person(self):
        self.assertOff("major version update", commits=[commit(message=update("major"))])

    def test_a_major_update_may_have_auto_merge_when_the_policy_releases_reviewed_updates(self):
        """The gate, not this switch, then holds it until its assessment says it looks safe."""
        self.assertOn(commits=[commit(message=update("major"))], policy="release")
        self.assertOff("major version update", commits=[commit(message=update("major"))], policy="missing")

    def test_a_frozen_issue_is_open(self):
        self.assertOff("a freeze-updates issue is open", frozen=([{"number": 4}],))

    def test_frozen_cannot_be_checked(self):
        calls = self.assertOff("could not be checked", frozen=(FAIL,), was_on=True)
        self.assertIn(DISABLE, calls)

    def test_branch_does_not_require_the_check(self):
        """Without a required check, switching auto-merge on would merge at once."""
        for name, branch_rules in (
            ("no rules", []),
            ("another check", rules(context="something-else")),
            ("the same name from another app", rules(integration=1)),
        ):
            with self.subTest(name):
                self.assertOff("does not require the check", branch_rules=branch_rules)

    # The repository's own CI checks, and what a repository with no website needs.

    def test_named_ci_checks_must_be_required_by_the_branch(self):
        self.assertOff('does not require the check "ci"', branch_rules=rules(more=()))
        self.assertOff('does not require the check "lint"', policy=["ci", "lint"])
        self.assertOn(policy=["ci", "lint"], branch_rules=rules(more=("ci", "lint")))

    def test_with_a_host_the_policy_need_name_none(self):
        self.assertOn(policy=[], branch_rules=rules(more=()))

    def test_without_a_host_the_policy_must_name_some(self):
        self.assertOff("it has no host and names no ci_checks", policy=["no host"], branch_rules=rules(more=()))
        self.assertOn(policy=["no host", "ci"])

    def test_never_switched_on_when_the_rules_cannot_be_read(self):
        status, out, calls = self.switch(branch_rules=FAIL)
        request_failed(self, status, out)
        self.assertNotIn(ENABLE, calls)

    def test_policy_that_cannot_be_read_or_names_no_check(self):
        self.assertOff("the policy could not be read", policy="missing")
        self.assertOff("names no required check", policy="no check named")

    def test_a_freeze_that_starts_while_this_runs_switches_it_back_off(self):
        """Looked at again once auto-merge is on."""
        status, out, calls = self.switch(frozen=((), [{"number": 4}]), was_on=True)
        self.assertEqual(status, 0, out)
        self.assertLess(calls.index(ENABLE), calls.index(DISABLE))
        self.assertIn("a freeze-updates issue is open", out)
        self.assertNotIn("Auto-merge is on", out)

    def test_the_second_look_failing_switches_it_back_off(self):
        status, out, calls = self.switch(frozen=((), FAIL), was_on=True)
        self.assertEqual(status, 0, out)
        self.assertIn(DISABLE, calls)

    def test_fails_when_github_refuses_to_switch_it_on(self):
        status, out, calls = self.switch(enable=FAIL)
        request_failed(self, status, out)
        self.assertNotIn("Auto-merge is on", out)


if __name__ == "__main__":
    unittest.main()
