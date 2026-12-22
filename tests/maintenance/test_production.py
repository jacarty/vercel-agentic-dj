"""What smoke-production.yml does after a production deployment or a daily
test: stop on a failed build, open or close the freeze-updates issue, and keep
releases frozen even when that issue could not be opened. Run from the
workflow file itself.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance
"""

import json
import os
import shutil
import unittest

from harness import FAIL, POLICY, GitHub, Text, load_yaml, request_failed, step, WORKFLOWS

WORKFLOW = "smoke-production.yml"
READ = step(WORKFLOW, "smoke", "Read the policy")
BUILT = step(WORKFLOW, "smoke", "Stop if the deployment failed to build")
ISSUE = step(WORKFLOW, "smoke", "Open, update or close the freeze-updates issue")
RECOVER_ENV = load_yaml(os.path.join(WORKFLOWS, WORKFLOW))["jobs"]["recover"]["env"]
# The recover job gives its steps the token and repository once, for the job.
RECORD = step(WORKFLOW, "recover", "Record the incident if no issue is open")
RECORD = dict(RECORD, env={**RECOVER_ENV, **RECORD["env"]})
FAILED = step(WORKFLOW, "recover", "Fail if releases could not be frozen")
ADVISORY = step(WORKFLOW, "smoke", "Report what the sign-in check could not do")

RUN = "https://github.example/o/r/actions/runs/1"
DAILY = "Daily smoke test: site down"
LIST = "issue list --label freeze-updates --state open --limit 100 --json number,title"
NEWEST = "api repos/o/r/commits/main"
LABEL = "label create freeze-updates --color B60205 --description A live site failed its smoke tests --force"
NEW = Text("https://github.example/o/r/issues/5")


class ReadPolicy(unittest.TestCase):
    """The sites and the Node version come from the policy. Which test-user
    secrets a step is given is worked out here for the daily run, and left to
    the site lookup after a deployment."""

    def read(self, event="schedule", sites=None):
        gh = GitHub(self)
        folder = os.path.join(gh.dir, ".github", "maintenance")
        os.makedirs(folder)
        shutil.copy(POLICY, folder)
        if sites is not None:
            path = os.path.join(folder, "policy.yml")
            data = load_yaml(POLICY)
            data["sites"] = sites
            with open(path, "w") as f:
                json.dump(data, f)  # JSON is YAML
        status, out = gh.run(READ, EVENT=event)
        return status, out, gh

    def test_writes_the_sites_and_the_node_version(self):
        status, out, gh = self.read()
        self.assertEqual(status, 0, out)
        policy = load_yaml(POLICY)
        self.assertEqual(gh.outputs["node"], policy["node"])
        with open(os.path.join(gh.dir, ".github", "sites.json")) as f:
            self.assertEqual(json.load(f)["sites"], policy["sites"])

    def test_the_daily_run_reads_the_test_user_secrets_the_sites_name(self):
        for event in ("schedule", "workflow_dispatch"):
            with self.subTest(event):
                status, out, gh = self.read(event)
                self.assertEqual(status, 0, out)
                self.assertEqual((gh.outputs["email_secret"], gh.outputs["password_secret"]),
                                 ("SMOKE_USER_EMAIL", "SMOKE_USER_PASSWORD"))

    def test_after_a_deployment_the_site_lookup_decides_and_this_names_none(self):
        status, out, gh = self.read("deployment_status")
        self.assertEqual(status, 0, out)
        self.assertNotIn("email_secret", gh.outputs)
        self.assertNotIn("password_secret", gh.outputs)

    def test_sites_that_do_not_sign_in_name_none(self):
        (site,) = load_yaml(POLICY)["sites"]
        status, out, gh = self.read(sites=[{k: v for k, v in site.items() if k != "signIn"}])
        self.assertEqual(status, 0, out)
        self.assertNotIn("email_secret", gh.outputs)

    def test_sites_that_name_different_secrets_fail_rather_than_use_one_pair_for_both(self):
        (site,) = load_yaml(POLICY)["sites"]
        other = dict(site, name="other", project="other", signIn=dict(site["signIn"], emailSecret="OTHER_EMAIL"))
        status, out, gh = self.read(sites=[site, other])
        self.assertNotEqual(status, 0, out)
        self.assertIn("different test-user secrets", out)


class Built(unittest.TestCase):
    THIS = "abc1234def" * 4
    NEWER = "fff9999000" * 4

    def built(self, state, newest=THIS):
        gh = self.gh = GitHub(self)
        gh.answer(NEWEST, FAIL if newest is FAIL else {"sha": newest})
        return gh.run(BUILT, STATE=state, SHA=self.THIS, BRANCH="main")

    def test_a_deployment_that_built_goes_on_to_be_tested(self):
        status, out = self.built("success")
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls, [])

    def test_a_failed_build_of_the_newest_commit_stops_the_job(self):
        for state in ("failure", "error", ""):
            with self.subTest(state):
                status, out = self.built(state)
                self.assertEqual(status, 1, out)
                self.assertIn("failed to build", out)

    def test_a_failed_build_that_a_newer_commit_replaced_is_not_an_incident(self):
        status, out = self.built("error", newest=self.NEWER)
        self.assertEqual(status, 0, out)
        self.assertIn("main has moved on to fff9999", out)
        self.assertNotIn("::error::", out)

    def test_a_failed_build_counts_when_the_newest_commit_cannot_be_read(self):
        for newest in (FAIL, None, "", "not a commit"):
            with self.subTest(newest):
                status, out = self.built("failure", newest=newest)
                self.assertEqual(status, 1, out)
                self.assertIn("failed to build", out)


class Issue(unittest.TestCase):
    def issue(self, event="deployment_status", tests="failure", built="success", open_issues=(), create=NEW, output=None):
        gh = self.gh = GitHub(self)
        self.body = os.path.join(gh.dir, "body.md")
        gh.answer(LIST, FAIL if open_issues is FAIL else list(open_issues))
        gh.answer(LABEL, {})
        for title in ("Site down: example-site (production deploy abc1234)", "Production deploy failed: example-site (abc1234)", DAILY):
            gh.answer(f"issue create --title {title} --label freeze-updates --body-file {self.body}", create)
        gh.answer(f"issue close 3 --comment The live site passed its smoke tests: {RUN}", {})
        gh.answer(f"issue comment 3 --body-file {self.body}", {})
        gh.answer(f"issue comment 4 --body-file {self.body}", {})
        if output is not None:
            with open(os.path.join(gh.dir, "output.txt"), "w") as f:
                f.write(output)
        status, out = gh.run(ISSUE, EVENT=event, TESTS=tests, BUILT=built, SITE="example-site",
                             SHA="abc1234def" if event == "deployment_status" else "", RUN_URL=RUN)
        return status, out

    def created(self):
        return [c.split(" --label")[0][len("issue create --title "):] for c in self.gh.calls if c.startswith("issue create")]

    def text(self):
        with open(self.body) as f:
            return f.read()

    def test_a_deploy_that_fails_its_tests_opens_an_issue(self):
        status, out = self.issue(output="1 failed\n")
        self.assertEqual(status, 0, out)
        self.assertEqual(self.created(), ["Site down: example-site (production deploy abc1234)"])
        self.assertEqual(self.gh.outputs, {"number": "5"})
        self.assertIn("smoke tests failed for **example-site**", self.text())
        self.assertIn("1 failed", self.text())
        self.assertIn("No update merges itself while this issue is open", self.text())

    def test_a_deploy_that_fails_to_build_opens_an_issue_that_says_so(self):
        status, out = self.issue(tests="skipped", built="failure")
        self.assertEqual(status, 0, out)
        self.assertEqual(self.created(), ["Production deploy failed: example-site (abc1234)"])
        self.assertEqual(self.gh.outputs, {"number": "5"})
        self.assertIn("failed to build", self.text())
        self.assertIn("still on the version before this one", self.text())
        self.assertNotIn("smoke tests failed", self.text())
        self.assertIn("(no test output)", self.text())

    def test_a_repeated_event_for_the_same_deployment_adds_to_its_issue(self):
        for built, title in (("success", "Site down: example-site (production deploy abc1234)"),
                             ("failure", "Production deploy failed: example-site (abc1234)")):
            with self.subTest(title):
                status, out = self.issue(tests="failure" if built == "success" else "skipped", built=built,
                                         open_issues=[{"number": 3, "title": DAILY}, {"number": 4, "title": title}])
                self.assertEqual(status, 0, out)
                self.assertEqual(self.created(), [])
                self.assertIn(f"issue comment 4 --body-file {self.body}", self.gh.calls)
                self.assertEqual(self.gh.outputs, {"number": "4"})

    def test_another_deployments_issue_does_not_stand_in_for_this_one(self):
        status, out = self.issue(open_issues=[{"number": 4, "title": "Site down: example-site (production deploy fff9999)"}])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.created(), ["Site down: example-site (production deploy abc1234)"])

    def test_an_issue_list_that_cannot_be_read_still_opens_an_issue(self):
        status, out = self.issue(open_issues=FAIL)
        self.assertEqual(status, 0, out)
        self.assertEqual(self.created(), ["Site down: example-site (production deploy abc1234)"])

    def test_a_job_that_broke_before_the_tests_says_the_site_was_not_tested(self):
        status, out = self.issue(tests="skipped")
        self.assertEqual(status, 0, out)
        self.assertEqual(self.created(), ["Site down: example-site (production deploy abc1234)"])
        self.assertIn("could not run", self.text())

    def test_a_deploy_that_passes_opens_nothing_and_closes_nothing(self):
        status, out = self.issue(tests="success", open_issues=[{"number": 3, "title": DAILY}])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls, [LIST])
        self.assertEqual(self.gh.outputs, {})

    def test_a_daily_failure_opens_one_issue_and_then_adds_to_it(self):
        status, out = self.issue(event="schedule")
        self.assertEqual(status, 0, out)
        self.assertEqual(self.created(), [DAILY])
        status, out = self.issue(event="schedule", open_issues=[{"number": 9, "title": "Site down: other"}, {"number": 3, "title": DAILY}])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.created(), [])
        self.assertIn(f"issue comment 3 --body-file {self.body}", self.gh.calls)
        self.assertEqual(self.gh.outputs, {"number": "3"})

    def test_a_daily_pass_closes_only_the_daily_issue(self):
        status, out = self.issue(event="schedule", tests="success",
                                 open_issues=[{"number": 9, "title": "Site down: example-site (production deploy abc1234)"},
                                              {"number": 3, "title": DAILY}])
        self.assertEqual(status, 0, out)
        self.assertEqual([c for c in self.gh.calls if c.startswith("issue close")],
                         [f"issue close 3 --comment The live site passed its smoke tests: {RUN}"])
        status, out = self.issue(event="schedule", tests="success",
                                 open_issues=[{"number": 9, "title": "Site down: example-site (production deploy abc1234)"}])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls, [LIST])

    def test_an_issue_that_cannot_be_opened_fails_the_step(self):
        status, out = self.issue(create=FAIL)
        request_failed(self, status, out)
        self.assertEqual(self.gh.outputs, {})

    def test_backticks_in_the_test_output_cannot_close_the_code_block(self):
        status, out = self.issue(output="```\n@someone look\n")
        self.assertEqual(status, 0, out)
        self.assertEqual(self.text().count("```"), 2)


class Record(unittest.TestCase):
    """Only an open freeze-updates issue stops the next update, so if the test job
    could not open one, the recover job must."""

    def record(self, count=(), label=None, create=NEW, event="deployment_status"):
        gh = self.gh = GitHub(self)
        self.body = os.path.join(gh.dir, "frozen.md")
        gh.answer(LIST, count if count is FAIL or isinstance(count, Text) else list(count))
        gh.answer(LABEL, {} if label is None else label)
        gh.answer(f"issue create --title Site down: releases are frozen --label freeze-updates --body-file {self.body}", create)
        return gh.run(RECORD, EVENT=event, RUN_URL=RUN)

    def test_after_a_deployment_the_daily_issue_does_not_count(self):
        """The next passing daily test closes it, and releases would resume."""
        status, out = self.record(count=[{"number": 3, "title": DAILY}])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.outputs, {"number": "5"})

    def test_after_a_daily_failure_the_daily_issue_is_the_record(self):
        status, out = self.record(count=[{"number": 3, "title": DAILY}], event="schedule")
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls, [LIST])

    def test_fails_when_the_count_is_not_a_number(self):
        status, out = self.record(count=Text(""))
        self.assertEqual(status, 1, out)
        self.assertIn("could not be counted", out)
        self.assertEqual(self.gh.calls, [LIST])

    def test_opens_an_issue_when_none_is_open(self):
        status, out = self.record()
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.outputs, {"number": "5"})
        self.assertEqual(self.gh.calls[-1],
                         f"issue create --title Site down: releases are frozen --label freeze-updates --body-file {self.body}")
        with open(self.body) as f:
            text = f.read()
        self.assertIn("No update merges itself while this issue is open", text)
        self.assertIn(RUN, text)

    def test_opens_nothing_when_one_is_already_open(self):
        status, out = self.record(count=[{"number": 5, "title": "Site down: example-site (production deploy abc1234)"}])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls, [LIST])
        self.assertEqual(self.gh.outputs, {})

    def test_fails_when_it_cannot_tell_or_cannot_open_one(self):
        for case in ({"count": FAIL}, {"label": FAIL}, {"create": FAIL}):
            with self.subTest(case):
                status, out = self.record(**case)
                request_failed(self, status, out)


class Failed(unittest.TestCase):
    def test_says_which_part_of_the_freeze_did_not_hold(self):
        status, out = GitHub(self).run(FAILED, FREEZE="failure", RECORD="success")
        self.assertEqual(status, 1, out)
        self.assertIn("Auto-merge could not be switched off", out)
        self.assertNotIn("No freeze-updates issue is open", out)
        status, out = GitHub(self).run(FAILED, FREEZE="success", RECORD="failure")
        self.assertEqual(status, 1, out)
        self.assertIn("No freeze-updates issue is open", out)
        self.assertNotIn("Auto-merge could not be switched off", out)


class Advisory(unittest.TestCase):
    """What the signed-in check could not do on production is reported under
    a label that freezes nothing."""

    ISSUES = "issue list --label maintenance-needs-you --state open --limit 100 --json number,title"
    LABEL = ("label create maintenance-needs-you --color FBCA04 "
             "--description A dependency update is waiting for a person --force")
    TITLE = "Sign-in check: a problem was reported"

    def report(self, advisories="example-site: session: Clerk did not load on the page\n", open_issues=(), create=NEW):
        gh = self.gh = GitHub(self)
        self.body = os.path.join(gh.dir, "advisory.md")
        gh.answer(self.ISSUES, FAIL if open_issues is FAIL else list(open_issues))
        gh.answer(self.LABEL, {})
        gh.answer(f"issue create --title {self.TITLE} --label maintenance-needs-you --body-file {self.body}", create)
        gh.answer(f"issue comment 6 --body-file {self.body}", {})
        if advisories is not None:
            with open(os.path.join(gh.dir, "advisories.txt"), "w") as f:
                f.write(advisories)
        return gh.run(ADVISORY, RUN_URL=RUN)

    def test_nothing_reported_means_nothing_done(self):
        for advisories in (None, ""):
            with self.subTest(advisories):
                status, out = self.report(advisories=advisories)
                self.assertEqual(status, 0, out)
                self.assertEqual(self.gh.calls, [])

    def test_opens_an_issue_that_is_not_a_site_down_issue(self):
        status, out = self.report()
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls[-1], f"issue create --title {self.TITLE} --label maintenance-needs-you --body-file {self.body}")
        self.assertFalse([c for c in self.gh.calls if "freeze-updates" in c])
        with open(self.body) as f:
            text = f.read()
        self.assertIn("- example-site: session: Clerk did not load on the page", text)
        self.assertIn("Releases are not frozen and nothing is reverted", text)

    def test_adds_to_the_issue_already_open(self):
        status, out = self.report(open_issues=[{"number": 5, "title": "Something else"}, {"number": 6, "title": self.TITLE}])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls[-1], f"issue comment 6 --body-file {self.body}")

    def test_a_failure_to_report_fails_only_this_step(self):
        status, out = self.report(create=FAIL)
        request_failed(self, status, out)
        self.assertIn("::warning title=Sign-in check::example-site: session: Clerk did not load on the page", out)
        self.assertIs(ADVISORY["continue-on-error"], True)


if __name__ == "__main__":
    unittest.main()
