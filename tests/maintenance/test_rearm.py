"""The rearm job of dependabot-automerge.yml: after an incident, daily and by
hand, it looks again at the updates that were left waiting. Run from the
workflow file itself.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance   (in the toolkit: -s patching/core/tests/maintenance)
"""

import os
import shutil
import unittest

from harness import FAIL, POLICY, GitHub, load_yaml, step

REARM = step("dependabot-automerge.yml", "rearm", "Look again at the open updates")
CHECK = load_yaml(POLICY)["required_check"]

FREEZE = "issue list --label freeze-updates --state open --json number"
UPDATES = "pr list --author app/dependabot --state open --limit 200 --json number,headRefOid,headRefName,autoMergeRequest"
BRANCH = "dependabot/npm_and_yarn/app-1"


def runs(workflow, sha, branch="dependabot%2Fnpm_and_yarn%2Fapp-1"):
    """Asked for by branch as well as commit, so another pull request on the
    same commit cannot supply the run."""
    return f"api repos/o/r/actions/workflows/{workflow}/runs?head_sha={sha}&branch={branch}&event=pull_request_target&per_page=1"


def run(number, status="completed", conclusion="success"):
    return {"workflow_runs": [{"id": number, "status": status, "conclusion": conclusion}]}


def jobs(**conclusions):
    names = {"scope": "scope", "policy": "policy / rules", "gate": CHECK}
    return {"jobs": [{"name": names[key], "conclusion": value} for key, value in conclusions.items()]}


FROZEN = jobs(scope="success", policy="success", gate="failure")
NONE = {"workflow_runs": []}


def update(number=7, sha="abc", on=False, branch=BRANCH):
    return {"number": number, "headRefOid": sha, "headRefName": branch,
            "autoMergeRequest": {"mergeMethod": "SQUASH"} if on else None}


class Rearm(unittest.TestCase):
    def rearm(self, updates=None, frozen=(), gate=None, gate_jobs=FROZEN, switch=None, rerun_gate=None, rerun_switch=None):
        gh = self.gh = GitHub(self)
        gh.answer(FREEZE, FAIL if frozen is FAIL else list(frozen))
        gh.answer(UPDATES, [update()] if updates is None else updates)
        gh.answer(runs("maintenance-gate.yml", "abc"), run(1, conclusion="failure") if gate is None else gate)
        gh.answer("api repos/o/r/actions/runs/1/jobs?per_page=100", gate_jobs)
        gh.answer(runs("dependabot-automerge.yml", "abc"), run(2) if switch is None else switch)
        gh.answer("run rerun 1 --failed", {} if rerun_gate is None else rerun_gate)
        gh.answer("run rerun 2", {} if rerun_switch is None else rerun_switch)
        folder = os.path.join(gh.dir, ".github", "maintenance")
        os.makedirs(folder)
        shutil.copy(POLICY, folder)
        return gh.run(REARM)

    def reruns(self):
        return [c for c in self.gh.calls if c.startswith("run rerun")]

    def test_an_update_the_freeze_held_gets_its_gate_and_auto_merge_looked_at_again(self):
        status, out = self.rearm()
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), ["run rerun 1 --failed", "run rerun 2"])
        self.assertIn("api repos/o/r/actions/runs/1/jobs?per_page=100", self.gh.paginated)

    def test_with_no_website_the_skipped_preview_job_does_not_count_as_a_hold(self):
        skipped = {"jobs": FROZEN["jobs"][:2] + [{"name": "smoke", "conclusion": "skipped"}] + FROZEN["jobs"][2:]}
        status, out = self.rearm(gate_jobs=skipped)
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), ["run rerun 1 --failed", "run rerun 2"])

    def test_an_update_held_for_review_is_not_tested_again_every_day(self):
        """Its needs-review job failed too, so it is not the final job alone: a person decides, not a repeat."""
        review = {"jobs": FROZEN["jobs"][:2] + [{"name": "smoke / preview", "conclusion": "success"},
                                                 {"name": "needs-review", "conclusion": "failure"}] + FROZEN["jobs"][2:]}
        status, out = self.rearm(gate_jobs=review)
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), [])
        self.assertIn("held by its own checks", out)

    def test_nothing_is_touched_while_releases_are_frozen(self):
        status, out = self.rearm(frozen=[{"number": 5}])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls, [FREEZE])
        self.assertIn("stay frozen", out)

    def test_fails_if_it_cannot_tell_whether_releases_are_frozen(self):
        status, out = self.rearm(frozen=FAIL)
        self.assertEqual(status, 1, out)
        self.assertEqual(self.reruns(), [])

    def test_an_update_held_by_its_own_checks_is_left_entirely_alone(self):
        for held in (jobs(scope="success", policy="failure", gate="failure"),
                     jobs(scope="failure", policy="skipped", gate="failure")):
            with self.subTest(held):
                status, out = self.rearm(gate_jobs=held)
                self.assertEqual(status, 0, out)
                self.assertEqual(self.reruns(), [])
                self.assertIn("held by its own checks", out)
                self.assertNotIn(runs("dependabot-automerge.yml", "abc"), self.gh.calls)

    def test_a_gate_run_that_was_cancelled_is_left_alone(self):
        for conclusion in ("cancelled", "timed_out", "skipped"):
            with self.subTest(conclusion):
                status, out = self.rearm(gate=run(1, conclusion=conclusion))
                self.assertEqual(status, 0, out)
                self.assertEqual(self.reruns(), [])
                self.assertIn(f'ended "{conclusion}"', out)

    def test_a_passed_update_with_no_auto_merge_run_is_reported(self):
        status, out = self.rearm(gate=run(1), switch=NONE)
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), [])
        self.assertIn("#7: no auto-merge run was found", out)

    def test_another_pull_request_on_the_same_commit_gets_its_own_runs(self):
        gh = self.gh = GitHub(self)
        gh.answer(FREEZE, [])
        gh.answer(UPDATES, [update(7), update(8, branch="other/branch")])
        gh.answer(runs("maintenance-gate.yml", "abc"), run(1))
        gh.answer(runs("dependabot-automerge.yml", "abc"), run(2))
        gh.answer(runs("maintenance-gate.yml", "abc", "other%2Fbranch"), run(3, conclusion="failure"))
        gh.answer("api repos/o/r/actions/runs/3/jobs?per_page=100", jobs(scope="success", policy="failure", gate="failure"))
        gh.answer("run rerun 2", {})
        folder = os.path.join(gh.dir, ".github", "maintenance")
        os.makedirs(folder)
        shutil.copy(POLICY, folder)
        status, out = gh.run(REARM)
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), ["run rerun 2"])
        self.assertIn("#8: held by its own checks", out)

    def test_an_update_that_passed_but_was_left_without_auto_merge_is_looked_at_again(self):
        """What happened to the first update: auto-merge was refused before the
        branch required the gate, and nothing asked again."""
        status, out = self.rearm(gate=run(1))
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), ["run rerun 2"])

    def test_an_update_already_set_to_merge_is_left_alone(self):
        status, out = self.rearm(updates=[update(on=True)], gate=run(1))
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), [])

    def test_a_frozen_update_with_auto_merge_still_on_only_gets_its_gate_repeated(self):
        status, out = self.rearm(updates=[update(on=True)])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), ["run rerun 1 --failed"])

    def test_runs_still_going_are_not_repeated(self):
        status, out = self.rearm(gate=run(1, status="in_progress", conclusion=None),
                                 switch=run(2, status="queued", conclusion=None))
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), [])
        status, out = self.rearm(gate=run(1), switch=run(2, status="queued", conclusion=None))
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), [])

    def test_an_update_the_gate_never_ran_on_is_reported_and_left(self):
        status, out = self.rearm(gate=NONE)
        self.assertEqual(status, 0, out)
        self.assertEqual(self.reruns(), [])
        self.assertIn("#7: the gate has not run on its newest commit", out)

    def test_no_open_updates_is_fine(self):
        status, out = self.rearm(updates=[])
        self.assertEqual(status, 0, out)
        self.assertEqual(self.gh.calls, [FREEZE, UPDATES])

    def test_one_update_that_cannot_be_read_does_not_stop_the_next(self):
        gh_updates = [update(6, "bad"), update()]
        gh = GitHub(self)
        self.gh = gh
        gh.answer(FREEZE, [])
        gh.answer(UPDATES, gh_updates)
        gh.answer(runs("maintenance-gate.yml", "bad"), FAIL)
        gh.answer(runs("maintenance-gate.yml", "abc"), run(1))
        gh.answer(runs("dependabot-automerge.yml", "abc"), run(2))
        gh.answer("run rerun 2", {})
        folder = os.path.join(gh.dir, ".github", "maintenance")
        os.makedirs(folder)
        shutil.copy(POLICY, folder)
        status, out = gh.run(REARM)
        self.assertEqual(status, 1, out)
        self.assertEqual(self.reruns(), ["run rerun 2"])
        self.assertIn("Not every open update could be looked at again", out)

    def test_fails_when_a_lookup_or_a_repeat_fails(self):
        for case in ({"gate_jobs": FAIL}, {"switch": FAIL}, {"rerun_gate": FAIL}, {"rerun_switch": FAIL}):
            with self.subTest(case):
                status, out = self.rearm(**case)
                self.assertEqual(status, 1, out)
                self.assertIn("Not every open update could be looked at again", out)

    def test_fails_when_the_updates_cannot_be_listed(self):
        status, out = self.rearm(updates=FAIL)
        self.assertEqual(status, 1, out)
        self.assertEqual(self.reruns(), [])


if __name__ == "__main__":
    unittest.main()
