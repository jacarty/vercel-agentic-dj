"""The "Freeze releases" step of smoke-production.yml must fail when it cannot
list the open updates, not pass having switched nothing off.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance
"""

import os
import stat
import subprocess
import tempfile
import textwrap
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
# In the toolkit the pipeline is in ../core; in a repository that has taken it on, it is the repository.
ROOT = os.path.join(os.path.dirname(HERE), "core")
if not os.path.isdir(ROOT):
    ROOT = os.path.dirname(os.path.dirname(HERE))
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "smoke-production.yml")

GH_STUB = r"""#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
case "$1 $2" in
  "pr list") [ "$STUB_LIST" = fail ] && exit 1; printf '%s\n' $STUB_LIST ;;
  "pr merge") [ "$3" = "$STUB_REFUSE" ] && exit 1; exit 0 ;;
  *) exit 9 ;;
esac
"""


def freeze_step():
    """The shell of the step named "Freeze releases", as the workflow has it."""
    with open(WORKFLOW) as f:
        lines = f.read().split("\n")
    start = lines.index("      - name: Freeze releases")
    run = next(i for i in range(start, len(lines)) if lines[i].strip() == "run: |")
    body = []
    for line in lines[run + 1:]:
        if line.strip() and not line.startswith(" " * 10):
            break
        body.append(line)
    return textwrap.dedent("\n".join(body))


def step_lines(name):
    """The lines of one step of the recover job, as the workflow has them."""
    with open(WORKFLOW) as f:
        lines = f.read().split("\n")
    start = lines.index("      - name: " + name)
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("      - ")), len(lines))
    return lines[start:end]


class FreezeWiring(unittest.TestCase):
    """The shell alone is not enough: the workflow must let the revert run after
    a failed freeze, and still end red."""

    def test_a_failed_freeze_does_not_stop_the_revert(self):
        self.assertIn("        continue-on-error: true", [line.split(" #")[0] for line in step_lines("Freeze releases")])
        self.assertIn("        id: freeze", step_lines("Freeze releases"))

    def test_a_failed_freeze_still_fails_the_job(self):
        step = step_lines("Fail if releases could not be frozen")
        self.assertIn("        if: always() && (steps.freeze.outcome == 'failure' || steps.record.outcome == 'failure')", step)
        self.assertTrue(any(line.strip() == "exit 1" for line in step))


class Freeze(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        stub = os.path.join(self.tmp.name, "gh")
        with open(stub, "w") as f:
            f.write(GH_STUB)
        os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)
        self.log = os.path.join(self.tmp.name, "gh.log")
        open(self.log, "w").close()

    def run_step(self, listing, refuse=""):
        env = dict(
            os.environ, PATH=self.tmp.name + os.pathsep + os.environ["PATH"],
            GH_LOG=self.log, STUB_LIST=listing, STUB_REFUSE=refuse,
        )
        done = subprocess.run(["bash", "-c", freeze_step()], env=env, capture_output=True, text=True)
        with open(self.log) as f:
            return done.returncode, f.read()

    def test_switches_auto_merge_off_on_each_update(self):
        status, calls = self.run_step("3 5")
        self.assertEqual(status, 0)
        self.assertIn("pr list --author app/dependabot --state open", calls)
        self.assertIn("pr merge 3 --disable-auto", calls)
        self.assertIn("pr merge 5 --disable-auto", calls)

    def test_fails_when_the_updates_cannot_be_listed(self):
        status, calls = self.run_step("fail")
        self.assertNotEqual(status, 0)
        self.assertNotIn("pr merge", calls)

    def test_fails_when_one_cannot_be_switched_off_but_tries_the_rest(self):
        status, calls = self.run_step("3 5", refuse="3")
        self.assertNotEqual(status, 0)
        self.assertIn("pr merge 5 --disable-auto", calls)


if __name__ == "__main__":
    unittest.main()
