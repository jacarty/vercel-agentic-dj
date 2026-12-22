"""Tests for revert-deploy.sh, against a scratch git repository and a stand-in for gh.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance
"""

import os
import stat
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
# In the toolkit the pipeline is in ../core; in a repository that has taken it on, it is the repository.
ROOT = os.path.join(os.path.dirname(HERE), "core")
if not os.path.isdir(ROOT):
    ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPTS = os.path.join(ROOT, ".github", "scripts")
SCRIPT = os.path.join(SCRIPTS, "revert-deploy.sh")

# A stand-in for gh. It records every call and answers from environment variables.
GH_STUB = r"""#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
case "$1 $2" in
  "api repos/o/r/commits/"*) echo "$STUB_AUTHOR" ;;
  "pr list") echo "" ;;
  "pr create") echo "https://github.invalid/o/r/pull/7" ;;
  "issue comment") exit 0 ;;
  *) echo "stub gh: unexpected call: $*" >&2; exit 9 ;;
esac
"""


def git(cwd, *args, name="t"):
    return subprocess.run(
        ["git", "-c", f"user.name={name}", "-c", "user.email=t@example.invalid", *args],
        cwd=cwd, check=True, capture_output=True, text=True,
    ).stdout.strip()


class RevertDeploy(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        t = self.tmp.name
        self.remote = os.path.join(t, "remote.git")
        git(t, "init", "-q", "--bare", "-b", "main", self.remote)
        self.repo = os.path.join(t, "work")
        git(t, "clone", "-q", self.remote, self.repo)
        self.write("package-lock.json", '{"x": 1}\n')
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "base")
        self.write("package-lock.json", '{"x": 2}\n')
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "bump x (#5)")
        self.sha = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "push", "-q", "origin", "HEAD:main")
        bin_dir = os.path.join(t, "bin")
        os.makedirs(bin_dir)
        stub = os.path.join(bin_dir, "gh")
        with open(stub, "w") as f:
            f.write(GH_STUB)
        os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)
        self.bin = bin_dir
        self.log = os.path.join(t, "gh.log")
        open(self.log, "w").close()

    def write(self, path, text):
        with open(os.path.join(self.repo, path), "w") as f:
            f.write(text)

    def run_revert(self, author="dependabot[bot] web-flow true", reason=None):
        env = dict(
            os.environ,
            PATH=self.bin + os.pathsep + os.environ["PATH"],
            GH_LOG=self.log,
            SHA=self.sha, BRANCH="main", GITHUB_REPOSITORY="o/r", ISSUE="9",
            STUB_AUTHOR=author,
        )
        env.pop("REASON", None)
        if reason is not None:
            env["REASON"] = reason
        open(self.log, "w").close()  # each run starts with an empty record of gh calls
        done = subprocess.run(["bash", SCRIPT], cwd=self.repo, env=env, capture_output=True, text=True)
        with open(self.log) as f:
            calls = f.read()
        return done.returncode, done.stdout + done.stderr, calls

    def revert_branch(self):
        return git(self.remote, "show", f"revert/{self.sha[:12]}:package-lock.json")

    def test_not_dependabot_is_left_alone(self):
        for author in ("someone web-flow true", "dependabot[bot] web-flow false", "dependabot[bot] someone true"):
            with self.subTest(author=author):
                status, out, calls = self.run_revert(author=author)
                self.assertEqual(status, 0, out)
                self.assertIn("Not reverted", out)
                self.assertNotIn("pr create", calls)

    def test_says_whether_the_build_or_the_tests_failed(self):
        status, out, calls = self.run_revert()
        self.assertEqual(status, 0, out)
        self.assertIn("failed the smoke tests", calls)
        self.assertIn("The broken deployment is live until then", calls)
        status, out, calls = self.run_revert(reason="build")
        self.assertEqual(status, 0, out)
        self.assertNotIn("smoke tests", calls)
        self.assertNotIn("broken deployment", calls)
        self.assertIn("its production deployment failed to build", calls)
        self.assertIn("the live site stays on the version before this update", calls)

    def test_opens_a_pull_request_for_the_owner(self):
        status, out, calls = self.run_revert()
        self.assertEqual(status, 0, out)
        self.assertIn("Revert ready: merge pull request #7", out)
        self.assertEqual(self.revert_branch(), '{"x": 1}')
        self.assertIn("pr create", calls)
        # It never merges, and never starts a workflow.
        self.assertNotIn("pr merge", calls)
        self.assertNotIn("api -X PUT", calls)
        self.assertNotIn("workflow run", calls)

    def test_branch_has_moved_on(self):
        self.write("README.md", "later\n")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "a later commit")
        git(self.repo, "push", "-q", "origin", "HEAD:main")
        status, out, calls = self.run_revert()
        self.assertEqual(status, 0, out)
        self.assertIn("has moved on", out)
        self.assertNotIn("pr create", calls)


if __name__ == "__main__":
    unittest.main()
