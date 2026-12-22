"""resolve-site.js: which site a deployment belongs to, and where the bypass
token may be sent. Also checks that policy.yml has what the lookup needs.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest

from harness import POLICY, ROOT, load_yaml

SCRIPT = os.path.join(ROOT, ".github", "scripts", "resolve-site.js")

SIGN_IN = {"provider": "clerk", "mode": "advisory", "emailSecret": "EXAMPLE_EMAIL", "passwordSecret": "EXAMPLE_PASSWORD"}
ONE = [{"name": "example-site", "repo": "o/r", "project": "example-site", "url": "https://example.com", "bypassSecret": "VERCEL_BYPASS_EXAMPLE",
        "signIn": SIGN_IN}]
TWO = ONE + [{"name": "blog", "repo": "o/r", "project": "blog-app", "url": "https://blog.example", "bypassSecret": "BYPASS_BLOG"}]
PREVIEW_URL = "https://example-site-abc123.vercel.app"


class ResolveSite(unittest.TestCase):
    def resolve(self, environment, url=PREVIEW_URL, sites=ONE, repo="o/r"):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        # The script reads ../sites.json, so it runs from a copy of that layout.
        scripts = os.path.join(tmp.name, ".github", "scripts")
        os.makedirs(scripts)
        shutil.copy(SCRIPT, scripts)
        if sites is not None:
            with open(os.path.join(tmp.name, ".github", "sites.json"), "w") as f:
                json.dump({"sites": sites}, f)
        output = os.path.join(tmp.name, "output")
        open(output, "w").close()
        done = subprocess.run(
            ["node", os.path.join(scripts, "resolve-site.js")],
            env=dict(os.environ, GITHUB_REPOSITORY=repo, GITHUB_OUTPUT=output, DEPLOY_ENVIRONMENT=environment, DEPLOY_URL=url),
            capture_output=True, text=True,
        )
        with open(output) as f:
            outputs = dict(line.split("=", 1) for line in f.read().splitlines())
        return done.returncode, outputs, done.stdout + done.stderr

    def assertNotResolved(self, message, production="false", **case):
        status, outputs, out = self.resolve(**case)
        self.assertEqual(status, 1, out)
        self.assertIn(message, out)
        # No site and no address: nothing can be tested, or sent a token.
        self.assertEqual(outputs, {"name": "", "production": production})

    def test_preview_of_the_only_site(self):
        status, outputs, out = self.resolve("Preview")
        self.assertEqual(status, 0, out)
        self.assertEqual(outputs, {"name": "example-site", "base_url": PREVIEW_URL, "secret": "VERCEL_BYPASS_EXAMPLE", "production": "false",
                                   "email_secret": "EXAMPLE_EMAIL", "password_secret": "EXAMPLE_PASSWORD"})

    def test_only_the_origin_of_a_preview_address_is_used(self):
        status, outputs, out = self.resolve("Preview", url=PREVIEW_URL + "/some/path?x=1")
        self.assertEqual(outputs.get("base_url"), PREVIEW_URL, out)

    def test_production_uses_the_public_address_and_no_token(self):
        status, outputs, out = self.resolve("Production", url="https://anything.example")
        self.assertEqual(status, 0, out)
        # The test user signs in on production too; only the bypass token is left out.
        self.assertEqual(outputs, {"name": "example-site", "base_url": "https://example.com", "secret": "", "production": "true",
                                   "email_secret": "EXAMPLE_EMAIL", "password_secret": "EXAMPLE_PASSWORD"})

    def test_a_named_project_picks_its_site(self):
        for separator in ("–", "-"):
            with self.subTest(separator):
                status, outputs, out = self.resolve(f"Preview {separator} blog-app", url="https://blog-app-abc.vercel.app", sites=TWO)
                self.assertEqual(status, 0, out)
                self.assertEqual((outputs["name"], outputs["secret"]), ("blog", "BYPASS_BLOG"))

    def test_a_site_with_no_sign_in_names_no_test_user_secrets(self):
        """So the tests are given no secret for it, and cannot sign in with another site's."""
        status, outputs, out = self.resolve("Preview – blog-app", url="https://blog-app-abc.vercel.app", sites=TWO)
        self.assertEqual(status, 0, out)
        self.assertEqual((outputs["email_secret"], outputs["password_secret"]), ("", ""))

    def test_each_site_names_its_own_test_user_secrets(self):
        sites = [ONE[0], dict(TWO[1], signIn=dict(SIGN_IN, emailSecret="BLOG_EMAIL", passwordSecret="BLOG_PASSWORD"))]
        status, outputs, out = self.resolve("Preview – blog-app", url="https://blog-app-abc.vercel.app", sites=sites)
        self.assertEqual(status, 0, out)
        self.assertEqual((outputs["email_secret"], outputs["password_secret"]), ("BLOG_EMAIL", "BLOG_PASSWORD"))

    def test_one_sites_token_is_not_sent_to_another_sites_preview(self):
        self.assertNotResolved("of the project blog-app", environment="Preview – blog-app", url=PREVIEW_URL, sites=TWO)

    def test_lower_case_names_are_understood(self):
        status, outputs, out = self.resolve("preview")
        self.assertEqual(status, 0, out)

    def test_an_unknown_project_is_not_resolved(self):
        self.assertNotResolved("matches no site", environment="Preview – other", sites=TWO)

    def test_no_project_named_with_several_sites_is_not_resolved(self):
        self.assertNotResolved("matches no site", environment="Preview", sites=TWO)

    def test_a_site_that_names_no_repository_is_not_used(self):
        """A policy copied from elsewhere must not test that repository's site."""
        (site,) = ONE
        unnamed = [{k: v for k, v in site.items() if k != "repo"}]
        self.assertNotResolved("matches no site", production="true", environment="Production", sites=unnamed)

    def test_another_repositorys_sites_are_not_used(self):
        self.assertNotResolved("matches no site", environment="Preview", repo="someone/else")

    def test_a_failed_production_lookup_still_says_production(self):
        """So a production deployment that cannot be matched still raises the alarm."""
        self.assertNotResolved("matches no site", production="true", environment="Production – other", sites=TWO)

    def test_an_environment_it_cannot_parse_is_not_resolved(self):
        self.assertNotResolved("Can't parse", environment="Staging")
        self.assertNotResolved("Can't parse", environment="")

    def test_a_site_with_no_bypass_secret_has_no_testable_preview(self):
        self.assertNotResolved("no bypassSecret", environment="Preview", sites=[dict(ONE[0], bypassSecret="")])

    def test_the_token_is_only_sent_to_a_plain_vercel_preview(self):
        for url in (
            "",
            "http://example-site-abc123.vercel.app",           # not https
            "https://example.com",                    # not vercel.app
            "https://vercel.app.evil.example",           # only looks like it
            "https://evil.example/example-site.vercel.app",    # in the path
            "https://a.b.vercel.app",                    # a name under a name
            "https://other-abc123.vercel.app",           # another project's preview
            "https://example-sites-abc123.vercel.app",    # only starts like this project's
            "https://example-site.vercel.app",             # not a preview of it
            "https://user:pass@example-site-abc123.vercel.app",
            "https://example-site-abc123.vercel.app:8443",
            "https://example-site-abc123.vercel.app\nname=other",
            "not a url",
        ):
            with self.subTest(url):
                # Refused by the check itself, not by the script falling over.
                self.assertNotResolved("has no URL" if not url else "isn't an https *.vercel.app address", environment="Preview", url=url)

    def test_fails_when_the_sites_cannot_be_read(self):
        status, outputs, out = self.resolve("Preview", sites=None)
        self.assertNotEqual(status, 0, out)
        self.assertEqual(outputs, {})

    def test_a_name_cannot_add_workflow_commands(self):
        status, outputs, out = self.resolve("Preview – x\n::set-output name=secret::y", sites=TWO)
        self.assertEqual(status, 1, out)
        self.assertEqual(len([line for line in out.splitlines() if line.startswith("::")]), 1, out)


class PolicySites(unittest.TestCase):
    """The lookup matches on fields of policy.yml. A site missing one would
    fail every check, so this fails first."""

    def test_every_site_has_what_the_lookup_and_the_tests_need(self):
        sites = load_yaml(POLICY)["sites"]
        self.assertTrue(sites)
        for site in sites:
            with self.subTest(site.get("name")):
                for field in ("name", "repo", "project", "url", "bypassSecret"):
                    self.assertTrue(site.get(field), f"{field} is missing")
                self.assertTrue(site["url"].startswith("https://"))
                self.assertTrue(site.get("checks"), "no checks")
                for field in ("provider", "mode", "emailSecret", "passwordSecret"):
                    self.assertTrue(site.get("signIn", {}).get(field), f"signIn.{field} is missing")

    def test_no_two_sites_share_a_name_or_a_project(self):
        """The lookup takes the first match, so a second would never be tested."""
        sites = load_yaml(POLICY)["sites"]
        for key in (lambda s: s["name"], lambda s: (s["repo"], s["project"])):
            found = [key(site) for site in sites]
            self.assertEqual(len(found), len(set(found)), found)


if __name__ == "__main__":
    unittest.main()
