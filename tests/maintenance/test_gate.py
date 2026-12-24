"""The maintenance gate's two decisions, run from the workflow file itself:
what kind of pull request this is, and whether the required check passes.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance   (in the toolkit: -s patching/core/tests/maintenance)
"""

import datetime
import os
import unittest

from harness import FAIL, GitHub, Pages, commit, request_failed, step

SCOPE = step("maintenance-gate.yml", "scope", "Decide what this pull request is")
RESULT = step("maintenance-gate.yml", "gate", "Report the result")

OPEN_PRS = "api repos/o/r/pulls?state=open&per_page=100"
COMMITS = "api repos/o/r/pulls/7/commits"
FROZEN = "issue list --label freeze-updates --state open --json number"
DEPENDABOT = "dependabot[bot]"
CLAUDE = "claude[bot]"
REPAIR = "repair:\n  paths:\n    - \"api/**\"\n  max_attempts: 2\n"


class Scope(unittest.TestCase):
    def decide(self, author=DEPENDABOT, commits=None, open_prs=(), head_repo="o/r", base="main",
               author_type=None, policy=REPAIR):
        gh = self.gh = GitHub(self)
        # The policy, where the step reads it: checked out beside it.
        os.makedirs(os.path.join(gh.dir, ".github", "maintenance"))
        with open(os.path.join(gh.dir, ".github", "maintenance", "policy.yml"), "w") as f:
            f.write("required_check: maintenance-gate\n" + policy)
        if author_type is None:
            author_type = "Bot" if author.endswith("[bot]") else "User"
        gh.answer(COMMITS, [commit()] if commits is None else commits)
        gh.answer(OPEN_PRS, open_prs if open_prs is FAIL or isinstance(open_prs, Pages) else list(open_prs))
        status, out = gh.run(
            SCOPE, PR="7", AUTHOR=author, AUTHOR_TYPE=author_type, SHA="abc", HEAD_REPO=head_repo, BASE_REF=base,
            DEFAULT_BRANCH="main",
        )
        return status, gh.outputs.get("kind"), out

    def assertHeld(self, reason, **case):
        status, kind, out = self.decide(**case)
        self.assertEqual(status, 1, out)
        self.assertIsNone(kind, out)
        self.assertIn(reason, out)

    def test_dependabots_own_commits_are_an_update(self):
        status, kind, out = self.decide(commits=[commit("c1"), commit("abc")])
        self.assertEqual((status, kind), (0, "update"), out)

    def test_a_persons_pull_request_is_not_an_update(self):
        status, kind, out = self.decide(author="someone", commits=[])
        self.assertEqual((status, kind), (0, "person"), out)

    def test_a_person_cannot_stand_in_for_an_updates_commit(self):
        """A check belongs to a commit, so a second pull request on a Dependabot
        update's commit must not pass as a person's."""
        dependabots = [{"number": 9, "user": {"login": DEPENDABOT}, "head": {"sha": "abc"}}]
        self.assertHeld("also the head of a Dependabot pull request", author="someone", open_prs=dependabots)

    def test_another_persons_pull_request_on_the_commit_is_fine(self):
        others = [{"number": 9, "user": {"login": "someone"}, "head": {"sha": "abc"}},
                  {"number": 8, "user": {"login": DEPENDABOT}, "head": {"sha": "other"}}]
        status, kind, out = self.decide(author="someone", open_prs=others)
        self.assertEqual((status, kind), (0, "person"), out)

    def test_held_when_the_open_pull_requests_cannot_be_listed(self):
        status, kind, out = self.decide(author="someone", open_prs=FAIL)
        request_failed(self, status, out)
        self.assertIsNone(kind, out)

    def test_every_page_of_open_pull_requests_is_read(self):
        dependabots = [{"number": 9, "user": {"login": DEPENDABOT}, "head": {"sha": "abc"}}]
        self.assertHeld("also the head of a Dependabot pull request", author="someone", open_prs=Pages([[], dependabots]))
        self.assertIn(OPEN_PRS, self.gh.paginated)

    def test_unsigned_commit_is_held(self):
        self.assertHeld("Someone other than Dependabot", commits=[commit(verified=False)])

    def test_commit_signed_by_someone_else_is_held(self):
        """Authored as Dependabot, but committed by an account that is not GitHub's."""
        self.assertHeld("Someone other than Dependabot", commits=[commit(committer="someone")])

    def test_a_persons_commit_on_the_update_is_held(self):
        self.assertHeld("Someone other than Dependabot", commits=[commit("c1"), commit(author="someone")])

    def test_an_earlier_commit_by_a_person_is_held(self):
        """Every commit is checked, not only the newest."""
        for earlier in (commit("c1", author="someone"), commit("c1", committer="someone"), commit("c1", verified=False)):
            with self.subTest(earlier=earlier):
                self.assertHeld("Someone other than Dependabot", commits=[earlier, commit("abc")])

    def test_every_page_of_commits_is_read(self):
        self.assertHeld("Someone other than Dependabot", commits=Pages([[commit("c1", author="someone")], [commit("abc")]]))
        status, kind, out = self.decide(commits=Pages([[commit("c1")], [commit("abc")]]))
        self.assertEqual((status, kind), (0, "update"), out)
        self.assertIn(COMMITS, self.gh.paginated)

    def test_a_commit_with_no_account_is_held(self):
        self.assertHeld("Someone other than Dependabot", commits=[commit(author=None)])

    def test_held_when_the_head_moved_while_this_ran(self):
        self.assertHeld("changed while this ran", commits=[commit("newer")])

    def test_held_when_the_commits_cannot_be_read(self):
        self.assertHeld("could not be read", commits=[])
        status, kind, out = self.decide(commits=FAIL)
        request_failed(self, status, out)
        self.assertIsNone(kind, out)

    def test_update_from_another_repository_is_held(self):
        self.assertHeld("from another repository", head_repo="other/r")

    def test_update_into_another_branch_is_held(self):
        """Held, not passed: a pass would stay on the commit if it were retargeted."""
        self.assertHeld("not into main", base="release")


class Fixed(Scope):
    """An update that Claude fixed: Dependabot's commits, then Claude's."""

    def test_claudes_commits_after_dependabots_are_a_repaired_update(self):
        status, kind, out = self.decide(commits=[commit("d1"), commit("d2"), commit("f1", CLAUDE), commit("abc", CLAUDE)])
        self.assertEqual((status, kind), (0, "repaired"), out)
        self.assertEqual(self.gh.outputs["update_sha"], "d2")

    def test_an_update_with_no_fix_names_no_update_commit(self):
        status, kind, out = self.decide()
        self.assertEqual((status, kind), (0, "update"), out)
        self.assertNotIn("update_sha", self.gh.outputs)

    def test_a_fix_before_dependabots_commit_is_held(self):
        self.assertHeld("Someone other than Dependabot", commits=[commit("d1"), commit("f1", CLAUDE), commit("abc")])

    def test_a_fix_with_no_update_under_it_is_held(self):
        self.assertHeld("Someone other than Dependabot", commits=[commit("abc", CLAUDE)])

    def test_a_fix_that_github_did_not_sign_is_held(self):
        for fix in (commit("abc", CLAUDE, verified=False), commit("abc", CLAUDE, committer="claude[bot]")):
            with self.subTest(fix=fix):
                self.assertHeld("Someone other than Dependabot", commits=[commit("d1"), fix])

    def test_a_merge_commit_by_claude_is_held(self):
        self.assertHeld("Someone other than Dependabot", commits=[commit("d1"), commit("abc", CLAUDE, parents=2)])

    def test_a_persons_commit_after_the_fix_is_held(self):
        self.assertHeld("Someone other than Dependabot", commits=[commit("d1"), commit("f1", CLAUDE), commit("abc", "someone")])

    def test_more_fixes_than_the_policy_allows_attempts_is_held(self):
        fixes = [commit("f1", CLAUDE), commit("f2", CLAUDE), commit("abc", CLAUDE)]
        self.assertHeld("the policy allows 2", commits=[commit("d1")] + fixes)

    def test_a_fix_is_held_when_the_policy_has_no_repair_paths(self):
        for policy in ("", "repair:\n  max_attempts: 3\n", "repair:\n  paths: []\n"):
            with self.subTest(policy=policy):
                self.assertHeld("the policy allows 0", commits=[commit("d1"), commit("abc", CLAUDE)], policy=policy)

    def test_a_limit_outside_one_to_three_is_held(self):
        self.assertHeld("could not be read", commits=[commit("d1"), commit("abc", CLAUDE)],
                        policy="repair:\n  paths: [\"api/**\"]\n  max_attempts: 9\n")

    def test_another_bots_pull_request_is_held(self):
        for bot in ("claude[bot]", "github-actions[bot]", "some-app[bot]"):
            with self.subTest(bot=bot):
                self.assertHeld("a bot this gate does not know", author=bot, commits=[])

    def test_a_bot_is_known_by_its_type_not_its_name(self):
        self.assertHeld("a bot this gate does not know", author="plain-name", author_type="Bot", commits=[])


class Host(unittest.TestCase):
    """Whether the repository has a website: its policy names a host."""

    def host(self, text):
        gh = GitHub(self)
        if text is not None:
            os.makedirs(os.path.join(gh.dir, ".github", "maintenance"))
            with open(os.path.join(gh.dir, ".github", "maintenance", "policy.yml"), "w") as f:
                f.write(text)
        status, out = gh.run(step("maintenance-gate.yml", "scope", "See whether the policy names a host"))
        self.assertEqual(status, 0, out)
        return gh.outputs["host"]

    def test_a_policy_with_a_host_asks_for_a_preview(self):
        self.assertEqual(self.host("host: {provider: vercel}\n"), "true")

    def test_a_policy_without_one_does_not(self):
        self.assertEqual(self.host("manifests: [go.mod]\n"), "false")

    def test_a_policy_that_cannot_be_read_asks_for_a_preview(self):
        self.assertEqual(self.host(None), "true")
        self.assertEqual(self.host("host: [unclosed\n"), "true")


class Result(unittest.TestCase):
    def report(self, scope="success", kind="update", policy="success", frozen=(), security="false", opened_days_ago=10,
               host="true", smoke="success", verdict="pass", reviewed="skipped",
               release="review:\n  assess: claude\n  release: true\n"):
        gh = GitHub(self)
        folder = os.path.join(gh.dir, ".github", "maintenance")
        os.makedirs(folder)
        with open(os.path.join(folder, "policy.yml"), "w") as f:
            f.write("required_check: maintenance-gate\n" + release)
        gh.answer(FROZEN, frozen if frozen is FAIL else list(frozen))
        opened = "not a date"
        if opened_days_ago is not None:
            then = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=opened_days_ago)
            opened = then.strftime("%Y-%m-%dT%H:%M:%SZ")
        return gh.run(RESULT, SCOPE=scope, KIND=kind, POLICY=policy, HOST=host, SMOKE=smoke, VERDICT=verdict, REVIEWED=reviewed,
                      SECURITY=security, OPENED=opened)

    def test_update_passes_when_the_rules_pass(self):
        status, out = self.report()
        self.assertEqual(status, 0, out)
        self.assertIn("**Passed.**", out)

    def test_a_repaired_update_is_judged_as_an_update_is(self):
        self.assertEqual(self.report(kind="repaired")[0], 0)
        self.assertEqual(self.report(kind="repaired", smoke="failure")[0], 1)
        self.assertEqual(self.report(kind="repaired", policy="failure", smoke="skipped")[0], 1)
        self.assertEqual(self.report(kind="repaired", frozen=[{"number": 3}])[0], 1)

    def test_update_needs_both_jobs_to_have_succeeded(self):
        for policy, smoke in (
            ("failure", "success"), ("success", "failure"),
            ("skipped", "success"), ("success", "skipped"),
            ("cancelled", "success"), ("success", "cancelled"),
            ("", "success"), ("success", ""),
        ):
            with self.subTest(policy=policy, smoke=smoke):
                status, out = self.report(policy=policy, smoke=smoke)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Passed.**", out)

    # With no host in the policy there is no preview to test.

    def test_without_a_host_the_skipped_smoke_tests_count(self):
        status, out = self.report(host="false", smoke="skipped")
        self.assertEqual(status, 0, out)

    def test_with_a_host_skipped_smoke_tests_never_count(self):
        self.assertEqual(self.report(host="true", smoke="skipped")[0], 1)
        self.assertEqual(self.report(host="", smoke="skipped")[0], 1)

    def test_without_a_host_the_rules_the_freeze_and_the_wait_still_apply(self):
        self.assertEqual(self.report(host="false", smoke="skipped", policy="failure")[0], 1)
        self.assertEqual(self.report(host="false", smoke="failure")[0], 1)
        self.assertEqual(self.report(host="false", smoke="skipped", frozen=[{"number": 4}])[0], 1)
        self.assertEqual(self.report(host="false", smoke="skipped", security="true", opened_days_ago=0)[0], 1)

    def test_update_is_held_while_a_freeze_issue_is_open(self):
        status, out = self.report(frozen=[{"number": 4}])
        self.assertEqual(status, 1, out)
        self.assertIn("freeze-updates issue is open", out)

    def test_update_is_held_when_the_freeze_cannot_be_checked(self):
        status, out = self.report(frozen=FAIL)
        self.assertEqual(status, 1, out)
        self.assertNotIn("**Passed.**", out)

    # A major or new 0.x version is tested, then held for a person.

    def test_an_update_that_needs_review_is_held_though_its_tests_passed(self):
        for reviewed in ("failure", "skipped", "cancelled", ""):
            with self.subTest(reviewed):
                status, out = self.report(verdict="review", reviewed=reviewed)
                self.assertEqual(status, 1, out)
                self.assertIn("**Held for review.**", out)
                self.assertIn("Preview smoke tests: success", out)
                self.assertNotIn("**Passed.**", out)

    def test_an_update_its_needs_review_job_released_passes(self):
        status, out = self.report(verdict="review", reviewed="success")
        self.assertEqual(status, 0, out)
        self.assertIn("**Passed.**", out)

    def test_switching_release_off_holds_an_update_released_before(self):
        """The final job may run again alone, days later: it reads the policy afresh."""
        for release in ("review:\n  assess: claude\n  release: false\n", "review:\n  assess: claude\n", ""):
            with self.subTest(release):
                status, out = self.report(verdict="review", reviewed="success", release=release)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Passed.**", out)

    def test_a_released_update_still_obeys_the_freeze_the_tests_and_the_wait(self):
        for case in (dict(frozen=[{"number": 1}]), dict(smoke="failure"), dict(security="true", opened_days_ago=0)):
            with self.subTest(case):
                status, out = self.report(verdict="review", reviewed="success", **case)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Passed.**", out)

    def test_an_update_that_needs_review_and_failed_its_tests_is_held_for_the_tests(self):
        status, out = self.report(verdict="review", smoke="failure")
        self.assertEqual(status, 1, out)
        self.assertIn("Preview smoke tests: failure", out)

    def test_only_the_word_pass_releases_an_update(self):
        """A verdict lost on the way from the rules must hold, not pass."""
        for verdict in ("", "passed", "PASS", "review\npass"):
            with self.subTest(verdict):
                status, out = self.report(verdict=verdict)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Passed.**", out)

    # The needs-review job: holds, unless the policy and an assessment of this commit both allow.

    HEAD = "a" * 40

    def needs_review(self, release="true", kind="update", smoke="success", comments=None, head=None):
        gh = GitHub(self)
        folder = os.path.join(gh.dir, ".github", "maintenance")
        os.makedirs(folder)
        with open(os.path.join(folder, "policy.yml"), "w") as f:
            f.write("required_check: maintenance-gate\n" + (f"review:\n  assess: claude\n  release: {release}\n" if release else ""))
        safe = {"user": {"login": "github-actions[bot]"}, "body": f"<!-- dependency-review:recommend:merge:{self.HEAD} -->"}
        gh.answer("api repos/o/r/issues/7/comments", [safe] if comments is None else comments)
        return gh.run(step("maintenance-gate.yml", "review", "Decide whether a person must merge it"),
                      PR="7", HEAD_SHA=self.HEAD if head is None else head, KIND=kind, SMOKE=smoke,
                      REVIEW="It is a major version update.\nIt moves a dependency to a new 0.x version (0.5.7 to 0.8.7), which can break like a major one.")

    def test_the_needs_review_job_says_why_and_holds(self):
        status, out = self.needs_review(release="false")
        self.assertEqual(status, 1, out)
        self.assertIn("- It is a major version update.", out)
        self.assertIn("- It moves a dependency to a new 0.x version (0.5.7 to 0.8.7)", out)
        self.assertIn("Preview smoke tests: success.", out)
        self.assertIn("held for a person to merge", out)

    def test_it_holds_unless_the_policy_says_release_in_so_many_words(self):
        for release in ("false", "", '"true"', "yes please", "1"):
            with self.subTest(release):
                status, out = self.needs_review(release=release)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Reviewed.**", out)

    def test_it_releases_a_tested_update_whose_assessment_says_this_commit_looks_safe(self):
        status, out = self.needs_review()
        self.assertEqual(status, 0, out)
        self.assertIn("**Reviewed.**", out)

    def test_it_holds_without_that_note_on_this_very_commit_from_the_review_step(self):
        note = "<!-- dependency-review:recommend:{}:{} -->"
        bot = "github-actions[bot]"
        for comments in ([], [{"user": {"login": bot}, "body": note.format("look-closer", self.HEAD)}],
                         [{"user": {"login": bot}, "body": note.format("do-not-merge", self.HEAD)}],
                         [{"user": {"login": bot}, "body": note.format("merge", "c" * 40)}],
                         [{"user": {"login": "someone"}, "body": note.format("merge", self.HEAD)}],
                         [{"user": {"login": "claude[bot]"}, "body": note.format("merge", self.HEAD)}], FAIL):
            with self.subTest(comments):
                status, out = self.needs_review(comments=comments)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Reviewed.**", out)

    def test_it_holds_an_update_that_carries_a_fix_or_did_not_pass_its_tests(self):
        for case in (dict(kind="repaired"), dict(kind=""), dict(smoke="failure"), dict(smoke="skipped"), dict(head="")):
            with self.subTest(case):
                status, out = self.needs_review(**case)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Reviewed.**", out)

    # A security update waits until its pull request is 3 days old.

    def test_a_security_update_opened_today_waits(self):
        status, out = self.report(security="true", opened_days_ago=0)
        self.assertEqual(status, 1, out)
        self.assertIn("**Waiting.** This is a security update, which waits 3 days", out)

    def test_a_security_update_waits_to_the_end_of_the_third_day(self):
        self.assertEqual(self.report(security="true", opened_days_ago=2.9)[0], 1)
        self.assertEqual(self.report(security="true", opened_days_ago=3.1)[0], 0)

    def test_a_version_update_does_not_wait(self):
        self.assertEqual(self.report(security="false", opened_days_ago=0)[0], 0)

    def test_an_update_waits_unless_the_rules_said_it_is_not_a_security_update(self):
        self.assertEqual(self.report(security="", opened_days_ago=0)[0], 1)

    def test_a_date_that_cannot_be_read_holds_a_security_update(self):
        status, out = self.report(security="true", opened_days_ago=None)
        self.assertEqual(status, 1, out)
        self.assertIn("could not be read", out)

    def test_a_persons_pull_request_passes_even_during_a_freeze(self):
        """The fix for an incident has to be able to merge."""
        status, out = self.report(kind="person", policy="skipped", smoke="skipped", frozen=[{"number": 4}])
        self.assertEqual(status, 0, out)

    def test_held_when_the_scope_job_did_not_succeed(self):
        for scope in ("failure", "cancelled", "skipped", ""):
            for kind in ("person", "update", ""):
                with self.subTest(scope=scope, kind=kind):
                    self.assertEqual(self.report(scope=scope, kind=kind)[0], 1)

    def test_an_unknown_kind_is_held(self):
        for kind in ("", "something-else"):
            with self.subTest(kind=kind):
                self.assertEqual(self.report(kind=kind)[0], 1)


if __name__ == "__main__":
    unittest.main()
