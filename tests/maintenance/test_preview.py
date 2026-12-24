"""The gate's preview tests (its smoke job), run from the workflow file itself: reading
the policy, waiting for the preview of the exact commit, and refusing to test
without the bypass secret.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance
"""

import json
import os
import shutil
import unittest

from harness import FAIL, POLICY, GitHub, load_yaml, step

READ = step("maintenance-gate.yml", "smoke", "Read the policy")
WAIT = step("maintenance-gate.yml", "smoke", "Wait for the preview of this commit")
SECRET = step("maintenance-gate.yml", "smoke", "Check this is a preview, and its bypass secret is set")

LIST = "api repos/o/r/deployments?sha=abcdef1234&per_page=100"
BOT = {"login": "vercel[bot]"}
PREVIEW = {"id": 5, "environment": "Preview", "creator": BOT}
PRODUCTION = {"id": 9, "environment": "Production", "creator": BOT}
READY = [{"state": "success", "environment_url": "https://x-abc.vercel.app", "target_url": "https://t.vercel.app", "creator": BOT}]


class ReadPolicy(unittest.TestCase):
    def read(self, edit=None):
        gh = GitHub(self)
        folder = os.path.join(gh.dir, ".github", "maintenance")
        os.makedirs(folder)
        shutil.copy(POLICY, folder)
        if edit:
            path = os.path.join(folder, "policy.yml")
            with open(path) as f:
                text = f.read()
            self.assertIn(edit[0], text)
            with open(path, "w") as f:
                f.write(text.replace(edit[0], edit[1]))
        status, out = gh.run(READ)
        return status, out, gh

    def test_writes_the_sites_and_the_wait(self):
        status, out, gh = self.read()
        self.assertEqual(status, 0, out)
        policy = load_yaml(POLICY)
        self.assertEqual(gh.outputs["wait_minutes"], str(policy["host"]["wait_minutes"]))
        # The Node version for the browser runner is the policy's, not the workflow's own.
        self.assertEqual(gh.outputs["node"], policy["node"])
        with open(os.path.join(gh.dir, ".github", "sites.json")) as f:
            self.assertEqual(json.load(f)["sites"], policy["sites"])

    def test_refuses_a_wait_outside_its_limits(self):
        wait = f'wait_minutes: {load_yaml(POLICY)["host"]["wait_minutes"]}'
        for bad in ("0", "21", "soon"):
            with self.subTest(bad):
                status, out, gh = self.read(edit=(wait, f"wait_minutes: {bad}"))
                self.assertNotEqual(status, 0, out)
                self.assertNotIn("wait_minutes", gh.outputs)


class WaitForPreview(unittest.TestCase):
    def wait(self, lists=((PREVIEW,),), statuses=(READY,), name=({"environment": "Preview"},), minutes="0"):
        """Each of lists, statuses and name is what GitHub answers on each look in turn."""
        gh = self.gh = GitHub(self)
        gh.program("sleep", "#!/usr/bin/env bash\nexit 0\n")  # so a retry costs no time
        gh.answer(LIST, *[found if found is FAIL else list(found) for found in lists])
        gh.answer("api repos/o/r/deployments/5", *name)
        gh.answer("api repos/o/r/deployments/5/statuses?per_page=100", *statuses)
        status, out = gh.run(WAIT, HEAD_SHA="abcdef1234", WAIT_MINUTES=minutes)
        return status, out, gh.outputs

    def assertReady(self, url="https://x-abc.vercel.app", environment="Preview", **case):
        status, out, outputs = self.wait(**case)
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.output_text, f"environment={environment}\nurl={url}\n")

    def assertNotTested(self, message, **case):
        status, out, outputs = self.wait(**case)
        self.assertEqual(status, 1, out)
        self.assertIn(message, out)
        self.assertEqual(self.gh.output_text, "")

    def test_ready(self):
        self.assertReady()

    def test_falls_back_to_the_target_url(self):
        self.assertReady("https://t.vercel.app", statuses=([{"state": "success", "environment_url": "", "target_url": "https://t.vercel.app", "creator": BOT}],))

    def test_picks_the_preview_not_production(self):
        self.assertReady(lists=((PRODUCTION, PREVIEW),))

    def test_picks_the_newest_preview(self):
        self.assertReady(lists=(({"id": 3, "environment": "Preview", "creator": BOT}, PREVIEW, {"id": 4, "environment": "Preview", "creator": BOT}),))

    def test_understands_how_the_host_may_write_the_name(self):
        """Lower case, or with the project after it when a repository has several."""
        for written in ("preview", "Preview – example-site"):
            with self.subTest(written):
                self.assertReady(environment=written, lists=(({"id": 5, "environment": written, "creator": BOT},),), name=({"environment": written},))

    def test_a_deployment_the_host_did_not_record_is_passed_over(self):
        """Anyone who can write to the repository can record a deployment with
        any address. The address is sent the bypass token and the test user."""
        for creator in ({"login": "someone"}, {"login": "github-actions[bot]"}, None):
            with self.subTest(creator):
                forged = {"id": 7, "environment": "Preview", "creator": creator}
                self.assertReady(lists=((PREVIEW, forged),))
                self.assertNotTested("No preview of abcdef1 was deployed", lists=((forged,),))

    def test_a_status_the_host_did_not_write_is_not_read(self):
        forged = {"state": "success", "environment_url": "https://evil-abc.vercel.app"}
        for creator in ({"login": "someone"}, None):
            with self.subTest(creator):
                theirs = dict(forged, creator=creator)
                self.assertNotTested("No preview of abcdef1 was deployed", statuses=([theirs],))
                # Newest first, as GitHub lists them: the host's own is the one used.
                self.assertReady(statuses=([theirs] + READY,))
                self.assertNotTested("No preview of abcdef1 was deployed", statuses=([theirs, {"state": "in_progress", "creator": BOT}],))
        # Nor can anyone else call the build failed, or name the host in an address.
        self.assertReady(statuses=([{"state": "failure", "creator": {"login": "someone"}}] + READY,))
        self.assertNotTested("No preview of abcdef1 was deployed", statuses=(
            [{"state": "success", "environment_url": "https://evil-abc.vercel.app\n\nvercel[bot]", "creator": {"login": "someone"}}],))

    def test_a_line_break_in_one_value_cannot_pass_for_the_next_value(self):
        self.assertNotTested("No preview of abcdef1 was deployed", statuses=(
            [{"state": "success\nhttps://evil-abc.vercel.app", "environment_url": "https://x-abc.vercel.app", "creator": BOT}],))

    def test_a_deployment_with_no_environment_name_is_passed_over(self):
        self.assertReady(lists=(({"id": 9, "environment": None, "creator": BOT}, PREVIEW),))

    def test_line_breaks_cannot_add_an_output(self):
        """What the host reports is written to the step's outputs, so a line
        break in it must not become a second output."""
        for name, url in (
            ("Preview\nurl=https://evil.example", "https://x-abc.vercel.app"),
            ("Preview\r\nurl=https://evil.example", "https://x-abc.vercel.app"),
            ("Preview", "https://x-abc.vercel.app\renvironment=Production"),
            ("Preview", "https://x-abc.vercel.app\nenvironment=Production"),
        ):
            with self.subTest(name=name, url=url):
                status, out, outputs = self.wait(name=({"environment": name},), statuses=([{"state": "success", "environment_url": url, "creator": BOT}],))
                text = self.gh.output_text
                self.assertEqual(status, 0, out)
                self.assertEqual(text.count("\n"), 2, text)
                self.assertNotIn("\r", text)
                self.assertTrue(text.startswith("environment=Preview"), text)
                self.assertNotIn("\nurl=https://evil.example", text)
                self.assertNotIn("\nenvironment=Production", text)

    def test_waits_for_a_preview_that_is_still_building(self):
        for state in ("in_progress", "queued", "pending", "inactive"):
            with self.subTest(state):
                self.assertReady(statuses=([{"state": state, "creator": BOT}], READY), minutes="1")

    def test_waits_for_a_preview_that_has_not_appeared(self):
        self.assertReady(lists=((PRODUCTION,), (PRODUCTION, PREVIEW)), minutes="1")

    def test_tries_again_when_github_cannot_be_reached(self):
        self.assertReady(lists=(FAIL, (PREVIEW,)), minutes="1")
        self.assertReady(statuses=(FAIL, READY), minutes="1")
        self.assertReady(name=(FAIL, {"environment": "Preview"}), minutes="1")

    def test_a_failed_build_is_not_tested(self):
        for state in ("failure", "error"):
            with self.subTest(state):
                self.assertNotTested("failed to build", statuses=([{"state": state, "creator": BOT}],))

    def test_times_out_while_still_building(self):
        for state in ("in_progress", "queued", "inactive"):
            with self.subTest(state):
                self.assertNotTested("No preview of abcdef1 was deployed", statuses=([{"state": state, "creator": BOT}],))

    def test_times_out_with_no_status(self):
        self.assertNotTested("No preview of abcdef1 was deployed", statuses=([],))
        self.assertNotTested("No preview of abcdef1 was deployed", statuses=(FAIL,))

    def test_times_out_with_no_preview(self):
        self.assertNotTested("No preview of abcdef1 was deployed", lists=((PRODUCTION,),))

    def test_times_out_when_github_cannot_be_reached(self):
        self.assertNotTested("No preview of abcdef1 was deployed", lists=(FAIL,))

    def test_times_out_when_the_name_cannot_be_read(self):
        self.assertNotTested("could not be read", name=(FAIL,))


class BypassSecret(unittest.TestCase):
    def check(self, production="false", site="example-site", secret_name="VERCEL_BYPASS_X", has_secret="true"):
        gh = GitHub(self)
        return gh.run(SECRET, PRODUCTION=production, SITE=site, SECRET_NAME=secret_name, HAS_SECRET=has_secret)

    def test_a_preview_with_its_secret_goes_ahead(self):
        status, out = self.check()
        self.assertEqual(status, 0, out)

    def test_a_missing_secret_stops_the_run(self):
        status, out = self.check(has_secret="false")
        self.assertEqual(status, 1, out)
        self.assertIn("VERCEL_BYPASS_X is not set", out)

    def test_anything_but_a_known_preview_stops_the_run(self):
        for case in ({"production": "true"}, {"production": ""}, {"site": ""}, {"secret_name": ""}):
            with self.subTest(case):
                status, out = self.check(**case)
                self.assertEqual(status, 1, out)
                self.assertIn("did not resolve to a preview", out)


class SignInReport(unittest.TestCase):
    STEP = step("maintenance-gate.yml", "smoke", "Pass on what the sign-in check reported")

    def test_shows_what_was_reported_and_never_fails(self):
        gh = GitHub(self)
        status, out = gh.run(self.STEP)
        self.assertEqual((status, out), (0, ""))
        with open(os.path.join(gh.dir, "advisories.txt"), "w") as f:
            f.write("example-site: refused: /api/entries answered 401 to a signed-in request, not 400\n")
        status, out = gh.run(self.STEP)
        self.assertEqual(status, 0, out)
        self.assertIn("::warning title=Sign-in check::example-site: refused: /api/entries answered 401", out)
        with open(gh.summary_file) as f:
            self.assertIn("- example-site: refused: /api/entries answered 401", f.read())

    def test_a_line_cannot_add_a_workflow_command_of_its_own(self):
        gh = GitHub(self)
        with open(os.path.join(gh.dir, "advisories.txt"), "w") as f:
            f.write("example-site: refused: 100%0A::error::made up\r\n")
        status, out = gh.run(self.STEP)
        self.assertEqual(status, 0, out)
        self.assertEqual(out.strip(), "::warning title=Sign-in check::example-site: refused: 100%250A::error::made up%0D")


if __name__ == "__main__":
    unittest.main()
