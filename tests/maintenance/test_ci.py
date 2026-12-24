"""maintenance-ci.yml's two decisions, run from the workflow file itself:
whether a pull request changes the pipeline, and whether its one result passes.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance
"""

import unittest

from harness import FAIL, GitHub, Pages, request_failed, step

CHANGED = step("maintenance-ci.yml", "changes", "See whether the pipeline changed")
RESULT = step("maintenance-ci.yml", "result", "Report the result")
FILES = "api repos/o/r/pulls/7/files?per_page=100"
PULL = "api repos/o/r/pulls/7"


def files(*names, renamed_from=None):
    listed = [{"filename": name} for name in names]
    if renamed_from:
        listed[-1]["previous_filename"] = renamed_from
    return listed


class Changes(unittest.TestCase):
    def changed(self, listed, event="pull_request", count=None):
        gh = self.gh = GitHub(self)
        gh.answer(FILES, listed)
        gh.answer(PULL, count if count is not None else {"changed_files": 2})
        status, out = gh.run(CHANGED, EVENT=event, PR="7")
        return status, gh.outputs.get("pipeline"), out

    def test_pipeline_files_are_checked(self):
        for name in (".github/workflows/smoke-production.yml", ".github/dependabot.yml", "tests/smoke/package-lock.json",
                     ".github/maintenance/policy.yml", "tests/maintenance/test_gate.py"):
            with self.subTest(name):
                status, pipeline, out = self.changed(files("README.md", name))
                self.assertEqual((status, pipeline), (0, "true"), out)

    def test_other_files_are_not(self):
        for name in ("package.json", "api/entries.js", "docs/dependency-maintenance.md", "tests/other/x.py",
                     "x/.github/workflows/y.yml", ".githubx/y"):
            with self.subTest(name):
                status, pipeline, out = self.changed(files(name))
                self.assertEqual((status, pipeline), (0, "false"), out)

    def test_a_file_moved_out_of_the_pipeline_is_checked(self):
        status, pipeline, out = self.changed(files("old/gate.yml", renamed_from=".github/workflows/maintenance-gate.yml"))
        self.assertEqual((status, pipeline), (0, "true"), out)

    def test_every_page_of_files_is_read(self):
        status, pipeline, out = self.changed(Pages([files("a.txt"), files(".github/workflows/maintenance-gate.yml")]))
        self.assertEqual((status, pipeline), (0, "true"), out)
        self.assertIn(FILES, self.gh.paginated)

    def test_checks_everything_when_there_are_too_many_files_to_list(self):
        """GitHub lists 3000 at most, so a pipeline file could be past the end."""
        for count in (3000, 4000):
            with self.subTest(count):
                status, pipeline, out = self.changed(files("README.md"), count={"changed_files": count})
                self.assertEqual((status, pipeline), (0, "true"), out)
        status, pipeline, out = self.changed(files("README.md"), count={"changed_files": 2999})
        self.assertEqual((status, pipeline), (0, "false"), out)

    def test_fails_when_the_number_of_files_cannot_be_read(self):
        status, pipeline, out = self.changed(files("README.md"), count=FAIL)
        request_failed(self, status, out)
        self.assertIsNone(pipeline)
        status, pipeline, out = self.changed(files("README.md"), count={})
        self.assertEqual(status, 1, out)
        self.assertIsNone(pipeline)

    def test_checks_everything_when_no_files_are_listed(self):
        status, pipeline, out = self.changed([])
        self.assertEqual((status, pipeline), (0, "true"), out)

    def test_checks_everything_when_run_by_hand(self):
        status, pipeline, out = self.changed(FAIL, event="workflow_dispatch")
        self.assertEqual((status, pipeline), (0, "true"), out)

    def test_fails_when_the_files_cannot_be_listed(self):
        status, pipeline, out = self.changed(FAIL)
        request_failed(self, status, out)
        self.assertIsNone(pipeline)


class Result(unittest.TestCase):
    def report(self, changes="success", pipeline="true", tests="success", lint="success"):
        return GitHub(self).run(RESULT, CHANGES=changes, PIPELINE=pipeline, TESTS=tests, LINT=lint)

    def test_passes_when_tests_and_lint_pass(self):
        status, out = self.report()
        self.assertEqual(status, 0, out)

    def test_passes_when_the_pipeline_did_not_change(self):
        status, out = self.report(pipeline="false", tests="skipped", lint="skipped")
        self.assertEqual(status, 0, out)

    def test_needs_both_jobs_to_have_succeeded(self):
        for tests, lint in (("failure", "success"), ("success", "failure"), ("skipped", "success"),
                            ("success", "skipped"), ("cancelled", "success"), ("success", "cancelled"), ("", "")):
            with self.subTest(tests=tests, lint=lint):
                status, out = self.report(tests=tests, lint=lint)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Passed.**", out)

    def test_fails_when_it_is_not_known_what_changed(self):
        for changes, pipeline in (("failure", "false"), ("cancelled", "false"), ("skipped", ""), ("success", ""), ("success", "maybe")):
            with self.subTest(changes=changes, pipeline=pipeline):
                status, out = self.report(changes=changes, pipeline=pipeline)
                self.assertEqual(status, 1, out)
                self.assertNotIn("**Passed.**", out)


if __name__ == "__main__":
    unittest.main()
