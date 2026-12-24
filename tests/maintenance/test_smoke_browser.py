"""The smoke tests themselves, run in a real browser against a stand-in site
(fake_site.js): the preview bypass token must never leave the preview's own
origin, and the signed-in check must tell "could not sign in" from "the site
refused a session", and act on each as the mode says.

These need Playwright and its browser, installed as the smoke workflows do:

    cd tests/smoke && npm ci --ignore-scripts && npx playwright install chromium

Without them the tests are skipped, unless REQUIRE_BROWSER is set, as it is
in the pipeline's own checks. Run from the repository root:

    python3 -m unittest discover -s tests/maintenance
"""

import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
# In the toolkit the pipeline is in ../core; in a repository that has taken it on, it is the repository.
ROOT = os.path.dirname(os.path.dirname(HERE))
SMOKE = os.path.join(ROOT, "tests", "smoke")
FAKE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake_site.js")
INSTALLED = os.path.exists(os.path.join(SMOKE, "node_modules", ".bin", "playwright"))

EMAIL = "smoke+clerk_test@example.invalid"
PASSWORD = "pw-under-test"
TOKEN = "good-token"
BYPASS = "bypass-under-test"
SIGNED_IN = {"name": "a signed-in request is accepted", "path": "/api/entries", "signedIn": True,
             "method": "POST", "status": 400, "contains": "Name is required"}


class Browser(unittest.TestCase):
    def setUp(self):
        if not INSTALLED:
            if os.environ.get("REQUIRE_BROWSER"):
                self.fail("Playwright is not installed in tests/smoke, and REQUIRE_BROWSER is set")
            self.skipTest("Playwright is not installed in tests/smoke")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        # A copy of the tests where a repository has them, tests/smoke, with their own
        # .github/sites.json, sharing the installed packages.
        self.smoke = os.path.join(self.dir, "tests", "smoke")
        os.makedirs(os.path.join(self.dir, ".github"))
        shutil.copytree(SMOKE, self.smoke, ignore=shutil.ignore_patterns(
            "node_modules", "test-results", "playwright-report", "results.json", "advisories.txt"))
        os.symlink(os.path.join(SMOKE, "node_modules"), os.path.join(self.smoke, "node_modules"))
        self.log = os.path.join(self.dir, "requests.log")
        open(self.log, "w").close()

    def run_smoke(self, checks, scenario="ok", mode="required", preview=True, send=BYPASS, credentials=True,
                  actions=False):
        # A new site for every run: one left over would answer with the last run's scenario.
        self.runs = getattr(self, "runs", 0) + 1
        ports = os.path.join(self.dir, f"ports-{self.runs}.json")
        open(self.log, "w").close()
        server = subprocess.Popen(["node", FAKE], env=dict(
            os.environ, SCENARIO=scenario, LOG=self.log, PORTS=ports, PROTECTED=BYPASS if preview else ""))
        self.addCleanup(server.wait)
        self.addCleanup(server.terminate)
        for _ in range(100):
            if os.path.exists(ports) and os.path.getsize(ports):
                break
            time.sleep(0.1)
        with open(ports) as f:
            self.ports = json.load(f)
        site = {"name": "fake", "url": f"http://127.0.0.1:{self.ports['site']}", "checks": checks,
                "signIn": {"provider": "clerk", "mode": mode}}
        with open(os.path.join(self.dir, ".github", "sites.json"), "w") as f:
            json.dump({"sites": [site]}, f)
        env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_ACTIONS", "SITE", "BASE_URL")}
        env.update(PREVIEW="true" if preview else "false", BYPASS_SECRET=send if preview else "",
                   SMOKE_SIGN_IN_WAIT_MS="1500")
        if actions:  # adds the reporter that turns failures into annotations
            env.update(GITHUB_ACTIONS="true")
        if credentials:
            env.update(SMOKE_USER_EMAIL=EMAIL, SMOKE_USER_PASSWORD=PASSWORD)
        else:
            env.pop("SMOKE_USER_EMAIL", None)
            env.pop("SMOKE_USER_PASSWORD", None)
        try:
            done = subprocess.run(["npx", "playwright", "test", "--workers=1"], cwd=self.smoke, env=env,
                                  capture_output=True, text=True, timeout=180)
        finally:
            server.terminate()
            server.wait()
        self.out = done.stdout + done.stderr
        return done.returncode

    @property
    def requests(self):
        with open(self.log) as f:
            return [json.loads(line) for line in f if line.strip()]

    @property
    def advisories(self):
        path = os.path.join(self.smoke, "advisories.txt")
        if not os.path.exists(path):
            return ""
        with open(path) as f:
            return f.read()

    def assertNothingLeaked(self):
        """Not in the output, and not in what is reported: both are copied into issues."""
        results = os.path.join(self.smoke, "results.json")
        self.assertTrue(os.path.exists(results), "the run wrote no results file")
        with open(results) as f:
            written = f.read()
        for secret in (EMAIL, PASSWORD, TOKEN, BYPASS):
            self.assertNotIn(secret, self.out)
            self.assertNotIn(secret, self.advisories)
            self.assertNotIn(secret, written)
        for request in self.requests:
            if request["server"] == "other":
                self.assertIsNone(request["bypass"], request)
                self.assertIsNone(request["auth"], request)
                self.assertFalse(request["cookie"], request)


class BypassToken(Browser):
    """The stand-in preview is protected, as a real one is: it answers 401
    without the token or the cookie it gives in return for the token."""

    def site(self):
        return [r for r in self.requests if r["server"] == "site"]

    def test_the_page_is_let_in_by_a_cookie_and_never_carries_the_token(self):
        status = self.run_smoke([{"path": "/", "title": "Fake site"}])
        self.assertEqual(status, 0, self.out)
        first, *rest = self.site()
        # Once, from outside the page, to ask for the cookie. Never from the page.
        self.assertEqual((first["path"], first["bypass"], first["cookie"]), ("/", BYPASS, False))
        self.assertTrue(rest)
        self.assertEqual([(r["bypass"], r["cookie"]) for r in rest], [(None, True)] * len(rest))

    def test_neither_follows_a_redirect_to_another_host(self):
        status = self.run_smoke([{"path": "/away"}])
        self.assertEqual(status, 0, self.out)
        arrived = [r for r in self.requests if r["server"] == "other"]
        self.assertTrue(arrived, "the redirect was never followed, so nothing was proved")
        for request in arrived:
            self.assertEqual((request["bypass"], request["cookie"]), (None, False), request)
        self.assertIn(("/away", None, True), [(r["path"], r["bypass"], r["cookie"]) for r in self.site()])

    def test_a_redirect_within_the_preview_is_still_let_in(self):
        status = self.run_smoke([{"path": "/moved", "title": "Fake site"}])
        self.assertEqual(status, 0, self.out)
        self.assertEqual([(r["path"], r["bypass"], r["cookie"]) for r in self.site()][1:],
                         [("/moved", None, True), ("/", None, True)])

    def test_a_plain_request_carries_the_token_and_follows_no_redirect(self):
        status = self.run_smoke([{"path": "/away", "raw": True, "status": 302}])
        self.assertEqual(status, 0, self.out)
        self.assertIn(("/away", BYPASS), [(r["path"], r["bypass"]) for r in self.site()])
        self.assertEqual([r for r in self.requests if r["server"] == "other"], [])

    def test_a_failed_check_does_not_print_an_answer_that_echoes_the_token(self):
        for check in ({"contains": "not there"}, {"jsonKeys": ["not there"]}):
            with self.subTest(check):
                status = self.run_smoke([dict(check, path="/echo", raw=True)], actions=True)
                self.assertEqual(status, 1, self.out)
                self.assertIn("not there", self.out)
                self.assertNothingLeaked()

    def test_without_the_token_the_preview_refuses_the_page(self):
        """So the tests above pass because of the token, not despite it."""
        status = self.run_smoke([{"path": "/", "title": "Fake site"}], send="not-the-token")
        self.assertEqual(status, 1, self.out)
        self.assertIn("The preview refused the bypass token (401)", self.out)
        self.assertNotIn("not-the-token", self.out)

    def test_the_request_for_the_cookie_follows_no_redirect_either(self):
        status = self.run_smoke([{"path": "/", "title": "Fake site"}], scenario="lure")
        self.assertEqual(status, 1, self.out)
        self.assertEqual([r for r in self.requests if r["server"] == "other"], [])

    def test_production_sends_none(self):
        status = self.run_smoke([{"path": "/", "title": "Fake site"}], preview=False)
        self.assertEqual(status, 0, self.out)
        self.assertEqual([(r["bypass"], r["cookie"]) for r in self.requests], [(None, False)])


class SignedIn(Browser):
    def test_a_session_the_site_accepts_passes(self):
        for preview in (True, False):
            with self.subTest(preview=preview):
                open(self.log, "w").close()
                status = self.run_smoke([SIGNED_IN], preview=preview)
                self.assertEqual(status, 0, self.out)
                self.assertEqual(self.advisories, "")
                (asked,) = [r for r in self.requests if r["path"] == "/api/entries"]
                self.assertEqual((asked["auth"], asked["type"], asked["body"]), (f"Bearer {TOKEN}", "application/json", "{}"))
                self.assertEqual(asked["bypass"], BYPASS if preview else None)
                self.assertIn("/signed-out", [r["path"] for r in self.requests])
                self.assertNothingLeaked()

    def test_it_answers_the_code_clerk_asks_a_new_browser_for(self):
        for scenario in ("code", "trust"):
            with self.subTest(scenario):
                status = self.run_smoke([SIGNED_IN], scenario=scenario)
                self.assertEqual(status, 0, self.out)
                self.assertIn("/code-sent", [r["path"] for r in self.requests])

    def test_credentials_are_not_handed_to_a_page_on_another_host(self):
        for preview in (True, False):
            with self.subTest(preview=preview):
                status = self.run_smoke([SIGNED_IN], scenario="hijack", preview=preview)
                self.assertEqual(status, 1, self.out)
                self.assertNotIn("/signed-out", [r["path"] for r in self.requests])
                self.assertIn("refused: the page to sign in on led to another host", self.out)
                arrived = [r["path"] for r in self.requests if r["server"] == "other"]
                self.assertIn("/landing", arrived, "the redirect was never followed, so nothing was proved")
                self.assertNotIn("/stolen", arrived)
                self.assertNothingLeaked()

    def test_nor_to_a_page_that_moves_to_another_host_while_clerk_loads(self):
        status = self.run_smoke([SIGNED_IN], scenario="drift", preview=False)
        self.assertEqual(status, 1, self.out)
        self.assertIn("refused: the page to sign in on led to another host", self.out)
        arrived = [r["path"] for r in self.requests if r["server"] == "other"]
        self.assertIn("/landing", arrived, "the page never moved, so nothing was proved")
        self.assertNotIn("/stolen", arrived)
        self.assertNothingLeaked()

    def test_a_preview_that_refuses_the_bypass_token_fails_even_in_advisory_mode(self):
        status = self.run_smoke([SIGNED_IN], mode="advisory", send="not-the-token")
        self.assertEqual(status, 1, self.out)
        self.assertIn("The preview refused the bypass token (401)", self.out)
        self.assertEqual(self.advisories, "")

    def test_a_site_that_is_down_is_the_site_failing_not_the_sign_in(self):
        status = self.run_smoke([SIGNED_IN], scenario="down", preview=False)
        self.assertEqual(status, 1, self.out)
        self.assertIn("refused: the page to sign in on did not load", self.out)
        self.assertEqual(self.advisories, "")

    def test_a_request_that_gets_no_answer_fails_without_its_headers_in_the_output(self):
        """Playwright's own error for this lists the request's headers, token included."""
        for preview in (True, False):
            with self.subTest(preview=preview):
                status = self.run_smoke([SIGNED_IN], scenario="reset", preview=preview, actions=True)
                self.assertEqual(status, 1, self.out)
                self.assertIn("refused: /api/entries gave no answer to a signed-in request", self.out)
                self.assertIn("::error", self.out)  # the annotations were written, and are checked too
                self.assertNothingLeaked()
        status = self.run_smoke([{"path": "/api/entries", "raw": True, "method": "POST", "status": 401,
                                  "headers": {"Authorization": "Bearer good-token"}}], scenario="reset", actions=True)
        self.assertEqual(status, 1, self.out)
        self.assertIn("::error", self.out)
        self.assertIn("/api/entries gave no answer", self.out)
        self.assertNothingLeaked()

    def test_a_raw_check_can_send_a_json_body_and_wait_longer(self):
        body = {"name": "a name", "count": 4}
        status = self.run_smoke([{"path": "/echo", "raw": True, "method": "POST", "body": body,
                                  "timeoutSeconds": 60, "contains": "content-type"}])
        self.assertEqual(status, 0, self.out)
        (sent,) = [r for r in self.requests if r["server"] == "site" and r["path"] == "/echo"]
        self.assertEqual((sent["method"], json.loads(sent["body"]), sent["type"]), ("POST", body, "application/json"))
        self.assertNothingLeaked()

    def test_a_sign_in_that_never_finishes_is_no_session(self):
        status = self.run_smoke([SIGNED_IN], scenario="crash", preview=False)
        self.assertEqual(status, 0, self.out)
        self.assertEqual(self.advisories, "fake: session: the signin did not finish\n")
        self.assertNothingLeaked()

    def test_a_mode_it_does_not_know_fails_and_is_not_read_as_advisory(self):
        for preview in (True, False):
            with self.subTest(preview=preview):
                status = self.run_smoke([SIGNED_IN], mode="require", preview=preview)
                self.assertEqual(status, 1, self.out)
                self.assertIn('signIn.mode must be "required" or "advisory"', self.out)

    def test_a_check_with_nothing_to_look_for_in_the_answer_is_not_run(self):
        for contains in ([], [""], ""):
            with self.subTest(contains=contains):
                status = self.run_smoke([dict(SIGNED_IN, contains=contains)])
                self.assertEqual(status, 1, self.out)
                self.assertIn('configuration: a signedIn check needs "status" and a "contains" that is not empty', self.out)
                self.assertNotIn("/api/entries", [r["path"] for r in self.requests])

    def test_a_session_the_site_refuses_fails_everywhere(self):
        """This is what a broken sign-in library on the server looks like."""
        for preview in (True, False):
            with self.subTest(preview=preview):
                status = self.run_smoke([SIGNED_IN], scenario="refused", preview=preview)
                self.assertEqual(status, 1, self.out)
                self.assertIn("refused: /api/entries answered 401 to a signed-in request, not 400", self.out)
                self.assertEqual(self.advisories, "")
                self.assertIn("/signed-out", [r["path"] for r in self.requests])
                self.assertNothingLeaked()

    def test_a_wrong_body_or_a_redirect_is_not_a_pass(self):
        status = self.run_smoke([dict(SIGNED_IN, contains="Something else")])
        self.assertEqual(status, 1, self.out)
        self.assertIn('refused: /api/entries answered 400 without "Something else"', self.out)
        self.assertNothingLeaked()
        status = self.run_smoke([SIGNED_IN], scenario="elsewhere")
        self.assertEqual(status, 1, self.out)
        self.assertIn("answered 307", self.out)
        self.assertNothingLeaked()

    def test_no_session_fails_a_preview_and_is_only_reported_on_production(self):
        for scenario, why in (("blocked", "Clerk refused the signin captcha_invalid"),
                              ("noclerk", "Clerk did not load on the page"),
                              ("stuck", "stopped at needs_new_password")):
            with self.subTest(scenario):
                status = self.run_smoke([SIGNED_IN], scenario=scenario)
                self.assertEqual(status, 1, self.out)
                self.assertIn(f"session: {why}", self.out)
                self.assertEqual(self.advisories, "")
                status = self.run_smoke([SIGNED_IN], scenario=scenario, preview=False)
                self.assertEqual(status, 0, self.out)
                self.assertEqual(self.advisories, f"fake: session: {why}\n")
                self.assertNotIn("/api/entries", [r["path"] for r in self.requests])
                self.assertNothingLeaked()
                os.remove(os.path.join(self.smoke, "advisories.txt"))

    def test_missing_credentials_fail_a_preview_and_are_reported_on_production(self):
        status = self.run_smoke([SIGNED_IN], credentials=False)
        self.assertEqual(status, 1, self.out)
        self.assertIn("configuration: SMOKE_USER_EMAIL and SMOKE_USER_PASSWORD are not both set", self.out)
        status = self.run_smoke([SIGNED_IN], credentials=False, preview=False)
        self.assertEqual(status, 0, self.out)
        self.assertIn("fake: configuration: SMOKE_USER_EMAIL and SMOKE_USER_PASSWORD are not both set", self.advisories)

    def test_advisory_mode_reports_every_failure_and_fails_none(self):
        for scenario, kind in (("refused", "refused"), ("blocked", "session")):
            for preview in (True, False):
                with self.subTest(scenario=scenario, preview=preview):
                    status = self.run_smoke([SIGNED_IN], scenario=scenario, mode="advisory", preview=preview)
                    self.assertEqual(status, 0, self.out)
                    self.assertIn(f"fake: {kind}: ", self.advisories)
                    self.assertNothingLeaked()
                    os.remove(os.path.join(self.smoke, "advisories.txt"))

    def test_a_refusal_stands_unless_a_later_try_passes(self):
        for scenario in ("refused,blocked", "blocked,refused"):
            with self.subTest(scenario):
                status = self.run_smoke([SIGNED_IN], scenario=scenario, preview=False)
                self.assertEqual(status, 1, self.out)
                self.assertIn("Signed-in check, refused: ", self.out)
                self.assertEqual(self.advisories, "")
        status = self.run_smoke([SIGNED_IN], scenario="refused,ok", preview=False)
        self.assertEqual(status, 0, self.out)
        self.assertEqual(self.advisories, "")

    def test_what_clerk_says_is_repeated_only_if_it_is_a_known_code(self):
        """Its codes come from the page, which could put the password in one."""
        status = self.run_smoke([SIGNED_IN], scenario="echo", preview=False)
        self.assertEqual(status, 0, self.out)
        self.assertEqual(self.advisories, "fake: session: Clerk refused the signin another reason\n")
        self.assertNotIn(f"secret{len(PASSWORD)}", self.out + self.advisories)

    def test_a_failure_is_tried_once_more_before_it_is_reported(self):
        status = self.run_smoke([SIGNED_IN], scenario="blocked", preview=False)
        self.assertEqual(status, 0, self.out)
        self.assertEqual(len([r for r in self.requests if r["path"] == "/"]), 2)
        self.assertEqual(self.advisories.count("\n"), 1)


if __name__ == "__main__":
    unittest.main()
