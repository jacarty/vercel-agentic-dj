"""How the workflows are wired together: triggers, conditions, permissions,
and which value feeds which variable.

The other tests run each step's shell with the variables it declares. These
check the parts around the shell that those tests cannot see, where a small
edit would leave every other test passing: a required check that no longer
always reports, a job that runs a pull request's code with a token, a variable
fed from the wrong place.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance   (in the toolkit: -s patching/core/tests/maintenance)
"""

import glob
import json
import os
import shutil
import re
import unittest

from harness import IN_TOOLKIT, POLICY, ROOT, WORKFLOWS, load_yaml, step

POLICY_DATA = load_yaml(POLICY)
REQUIRED = POLICY_DATA["required_check"]
ACTIONS = 15368  # the GitHub Actions app
DEFAULT_BRANCH = "${{ github.event.repository.default_branch }}"
# What a job that only reads the policy checks out: the policy and its reader, and nothing else.
POLICY_FILES = ".github/maintenance\n.github/scripts\n"
PR_HEAD = "${{ github.event.pull_request.head.sha }}"


def workflow(name):
    data = load_yaml(os.path.join(WORKFLOWS, name))
    data["on"] = data.pop("true", data.get("on"))  # YAML reads a bare `on` as true
    return data


def every_workflow():
    return {os.path.basename(path): workflow(os.path.basename(path)) for path in sorted(glob.glob(os.path.join(WORKFLOWS, "*.yml")))}


def checkouts(job):
    return [s for s in job.get("steps", []) if s.get("uses", "").startswith("actions/checkout@")]


class EveryWorkflow(unittest.TestCase):
    def test_starts_with_no_permissions(self):
        """Each job then asks for what it needs, and nothing gets more by default."""
        for name, data in every_workflow().items():
            with self.subTest(name):
                self.assertEqual(data.get("permissions"), {})

    def test_actions_are_pinned_to_a_commit(self):
        for name, data in every_workflow().items():
            for job_name, job in data["jobs"].items():
                uses = [job["uses"]] if "uses" in job else [s["uses"] for s in job.get("steps", []) if "uses" in s]
                for used in uses:
                    with self.subTest(workflow=name, uses=used):
                        if used.startswith("./"):
                            continue  # a workflow of this repository, from the same commit
                        self.assertRegex(used, r"^[\w.-]+/[\w./-]+@[0-9a-f]{40}$")

    def test_no_expression_is_written_into_a_script(self):
        """A value reaches a script through env:, where it is data. Written
        into the script, text from a pull request could run as commands."""
        for name, data in every_workflow().items():
            for job_name, job in data["jobs"].items():
                for s in job.get("steps", []):
                    with self.subTest(workflow=name, job=job_name, step=s.get("name")):
                        self.assertNotIn("${{", s.get("run", ""))

    def test_jobs_run_on_a_pinned_image_with_a_time_limit(self):
        for name, data in every_workflow().items():
            for job_name, job in data["jobs"].items():
                if "uses" in job:
                    continue
                with self.subTest(workflow=name, job=job_name):
                    self.assertRegex(job["runs-on"], r"^ubuntu-\d+\.\d+$")
                    self.assertLessEqual(job["timeout-minutes"], 30)

    def test_only_the_revert_keeps_its_checkout_credentials(self):
        """A token left in the checkout can be read by whatever runs next."""
        for name, data in every_workflow().items():
            for job_name, job in data["jobs"].items():
                for s in checkouts(job):
                    with self.subTest(workflow=name, job=job_name, step=s.get("name")):
                        kept = s.get("with", {}).get("persist-credentials") is not False
                        self.assertEqual(kept, (name, job_name) == ("smoke-production.yml", "recover"))


class Gate(unittest.TestCase):
    wf = workflow("maintenance-gate.yml")
    jobs = wf["jobs"]

    def test_runs_only_for_pull_requests_from_the_default_branchs_copy(self):
        self.assertEqual(list(self.wf["on"]), ["pull_request_target"])
        self.assertTrue({"opened", "synchronize", "reopened"} <= set(self.wf["on"]["pull_request_target"]["types"]))

    def test_never_checks_out_or_runs_the_pull_request(self):
        # The final job reads the policy too, from the default branch and nothing else.
        for job in ("gate", "review"):
            (policy,) = checkouts(self.jobs[job])
            self.assertEqual(policy["with"], {"ref": DEFAULT_BRANCH, "persist-credentials": False,
                                              "sparse-checkout": POLICY_FILES})
        # The scope job reads the policy, from the default branch and nothing else.
        (policy,) = checkouts(self.jobs["scope"])
        self.assertEqual(policy["with"], {"ref": DEFAULT_BRANCH, "persist-credentials": False,
                                          "sparse-checkout": POLICY_FILES})

    def test_the_required_check_always_reports(self):
        gate = self.jobs["gate"]
        self.assertEqual(gate["name"], REQUIRED)
        self.assertEqual(gate["if"], "always()")
        self.assertEqual(set(gate["needs"]), {"scope", "policy", "smoke", "review"})
        self.assertEqual(gate["permissions"], {"contents": "read", "issues": "read"})

    def test_the_result_reads_each_job_it_depends_on(self):
        env = step("maintenance-gate.yml", "gate", "Report the result")["env"]
        self.assertEqual(env["SCOPE"], "${{ needs.scope.result }}")
        self.assertEqual(env["KIND"], "${{ needs.scope.outputs.kind }}")
        self.assertEqual(env["POLICY"], "${{ needs.policy.result }}")
        self.assertEqual(env["SMOKE"], "${{ needs.smoke.result }}")
        self.assertEqual(env["HOST"], "${{ needs.scope.outputs.host }}")
        self.assertEqual(env["VERDICT"], "${{ needs.policy.outputs.verdict }}")
        # Whether to wait comes from the rules, and since when from GitHub's own record.
        self.assertEqual(env["SECURITY"], "${{ needs.policy.outputs.security }}")
        self.assertEqual(env["OPENED"], "${{ github.event.pull_request.created_at }}")
        self.assertEqual(self.jobs["policy"]["outputs"], {"security": "${{ steps.rules.outputs.security }}",
                                                          "verdict": "${{ steps.rules.outputs.verdict }}",
                                                          "review": "${{ steps.rules.outputs.review }}"})

    def test_an_update_that_needs_review_fails_a_job_of_its_own(self):
        """The daily re-check and the review workflow both know it by this job."""
        review = self.jobs["review"]
        self.assertEqual(review["name"], "needs-review")
        self.assertEqual(review["if"], "always() && needs.policy.result == 'success' && needs.policy.outputs.verdict == 'review'")
        self.assertEqual(set(review["needs"]), {"scope", "policy", "smoke"})
        self.assertEqual(review["permissions"], {"contents": "read", "pull-requests": "read"})
        env = step("maintenance-gate.yml", "review", "Decide whether a person must merge it")["env"]
        self.assertEqual(env["HEAD_SHA"], "${{ github.event.pull_request.head.sha }}")
        self.assertEqual(env["KIND"], "${{ needs.scope.outputs.kind }}")
        self.assertEqual(env["SMOKE"], "${{ needs.smoke.result }}")
        # The policy it reads is the default branch's, never the update's.
        (checkout,) = [s for s in review["steps"] if s.get("uses", "").startswith("actions/checkout@")]
        self.assertEqual(checkout["with"]["ref"], "${{ github.event.repository.default_branch }}")
        self.assertIs(checkout["with"]["persist-credentials"], False)
        self.assertEqual(step("maintenance-gate.yml", "gate", "Report the result")["env"]["REVIEWED"], "${{ needs.review.result }}")

    def test_the_kind_comes_from_the_scope_step(self):
        self.assertEqual(self.jobs["scope"]["outputs"], {"kind": "${{ steps.kind.outputs.kind }}",
                                                         "update_sha": "${{ steps.kind.outputs.update_sha }}",
                                                         "host": "${{ steps.host.outputs.host }}"})
        scope = step("maintenance-gate.yml", "scope", "Decide what this pull request is")
        self.assertEqual(scope["id"], "kind")
        self.assertEqual(scope["env"]["SHA"], PR_HEAD)
        self.assertEqual(scope["env"]["AUTHOR"], "${{ github.event.pull_request.user.login }}")
        self.assertEqual(scope["env"]["AUTHOR_TYPE"], "${{ github.event.pull_request.user.type }}")
        self.assertEqual(scope["env"]["HEAD_REPO"], "${{ github.event.pull_request.head.repo.full_name }}")
        self.assertEqual(scope["env"]["BASE_REF"], "${{ github.event.pull_request.base.ref }}")
        self.assertEqual(scope["env"]["DEFAULT_BRANCH"], DEFAULT_BRANCH)
        self.assertEqual(self.jobs["scope"]["permissions"], {"pull-requests": "read", "contents": "read"})

    def test_the_rules_run_for_an_update_on_its_head_commit(self):
        rules = step("maintenance-gate.yml", "policy", "Apply the rules")
        self.assertEqual(rules["env"]["HEAD_SHA"], PR_HEAD)
        self.assertEqual(self.jobs["policy"]["needs"], "scope")
        kinds = "needs.scope.outputs.kind == 'update' || needs.scope.outputs.kind == 'repaired'"
        self.assertEqual(self.jobs["policy"]["if"], kinds)
        # The rules are told where Dependabot's commits end and Claude's begin.
        self.assertEqual(rules["env"]["UPDATE_SHA"], "${{ needs.scope.outputs.update_sha }}")
        self.assertEqual(rules["env"]["BASE_SHA"], "${{ github.event.pull_request.base.sha }}")
        self.assertEqual(self.jobs["policy"]["permissions"], {"contents": "read"})
        self.assertNotIn("secrets", str(self.jobs["policy"]))
        # The preview is given the bypass token and the test user, so it is
        # tested only once the rules have passed the update, and only where
        # the policy names a host.
        smoke = self.jobs["smoke"]
        self.assertEqual(step("maintenance-gate.yml", "smoke", "Wait for the preview of this commit")["env"]["HEAD_SHA"], PR_HEAD)
        self.assertEqual(set(smoke["needs"]), {"scope", "policy"})
        self.assertEqual(smoke["if"], f"({kinds}) && needs.policy.result == 'success' && needs.scope.outputs.host == 'true'")
        self.assertEqual(smoke["permissions"], {"contents": "read", "deployments": "read"})

    def test_the_rules_and_the_preview_tests_keep_the_names_other_workflows_find_them_by(self):
        """The assessment, the fix loop and the daily re-check read the gate's jobs by name."""
        self.assertEqual(self.jobs["policy"]["name"], "policy / rules")
        self.assertEqual(self.jobs["smoke"]["name"], "smoke / preview")
        self.assertFalse([name for name, job in self.jobs.items() if "uses" in job])


class Rules(unittest.TestCase):
    job = workflow("maintenance-gate.yml")["jobs"]["policy"]

    def test_the_script_comes_from_the_default_branch_and_the_update_is_only_data(self):
        script, update = checkouts(self.job)
        self.assertEqual(script["with"]["ref"], DEFAULT_BRANCH)
        self.assertNotIn("path", script["with"])
        self.assertEqual(update["with"]["ref"], PR_HEAD)
        self.assertEqual(update["with"]["path"], "pr")
        self.assertEqual(self.job["permissions"], {"contents": "read"})

    def test_nothing_from_the_update_is_run(self):
        """Its folder is only ever named as PR_DIR, for the rules script to read."""
        for s in self.job["steps"]:
            folder = os.path.normpath(s.get("working-directory", "."))
            self.assertFalse(folder == "pr" or folder.startswith("pr" + os.sep), folder)
            for line in s.get("run", "").splitlines():
                self.assertIsNone(re.search(r"(^|[\s\"'=(;&|])(\./)?pr(/|\s|$)|PR_DIR", line), line)
        (rules,) = [s for s in self.job["steps"] if s.get("name") == "Apply the rules"]
        self.assertEqual(rules["env"]["PR_DIR"], "pr")
        self.assertEqual(rules["run"].count("bash "), 1)
        self.assertIn("bash .github/scripts/dependency-policy.sh\n", rules["run"])


class Smoke(unittest.TestCase):
    job = workflow("maintenance-gate.yml")["jobs"]["smoke"]

    def test_the_tests_come_from_the_default_branch_never_the_update(self):
        """They are sent the bypass token, so the update must not supply them."""
        (checkout,) = checkouts(self.job)
        self.assertEqual(checkout["with"]["ref"], DEFAULT_BRANCH)
        self.assertEqual(self.job["permissions"], {"contents": "read", "deployments": "read"})

    def test_waits_for_the_commit_it_was_given(self):
        wait = step("maintenance-gate.yml", "smoke", "Wait for the preview of this commit")
        self.assertEqual(wait["id"], "wait")
        self.assertEqual(wait["env"]["HEAD_SHA"], PR_HEAD)
        self.assertEqual(wait["env"]["WAIT_MINUTES"], "${{ steps.policy.outputs.wait_minutes }}")
        self.assertEqual(step("maintenance-gate.yml", "smoke", "Read the policy")["id"], "policy")

    def test_node_is_the_version_the_policy_names(self):
        """Not a number written into the workflow: the policy is where it is kept up."""
        for workflow_name, job, policy_step in (("maintenance-gate.yml", "smoke", "policy"), ("smoke-production.yml", "smoke", "policy"),
                                                ("maintenance-ci.yml", "tests", "policy")):
            with self.subTest(workflow_name):
                (setup,) = [s for s in workflow(workflow_name)["jobs"][job]["steps"] if s.get("uses", "").startswith("actions/setup-node@")]
                self.assertEqual(setup["with"]["node-version"], f"${{{{ steps.{policy_step}.outputs.node }}}}")

    def test_the_site_is_found_from_what_the_wait_reported(self):
        site = step("maintenance-gate.yml", "smoke", "Find the site for this preview")
        self.assertEqual(site["id"], "site")
        self.assertEqual(site["run"], "node .github/scripts/resolve-site.js")
        self.assertEqual(site["env"], {
            "DEPLOY_ENVIRONMENT": "${{ steps.wait.outputs.environment }}",
            "DEPLOY_URL": "${{ steps.wait.outputs.url }}",
        })

    def test_the_secret_is_the_one_the_site_names_and_must_be_set(self):
        check = step("maintenance-gate.yml", "smoke", "Check this is a preview, and its bypass secret is set")
        self.assertEqual(check["env"], {
            "PRODUCTION": "${{ steps.site.outputs.production }}",
            "SITE": "${{ steps.site.outputs.name }}",
            "SECRET_NAME": "${{ steps.site.outputs.secret }}",
            "HAS_SECRET": "${{ steps.site.outputs.secret != '' && secrets[steps.site.outputs.secret] != '' }}",
        })

    def test_the_tests_are_told_it_is_a_preview_and_sent_to_the_resolved_address(self):
        run = step("maintenance-gate.yml", "smoke", "Run the smoke tests")
        self.assertEqual(run["env"], {
            "SITE": "${{ steps.site.outputs.name }}",
            "BASE_URL": "${{ steps.site.outputs.base_url }}",
            "PREVIEW": "true",
            "BYPASS_SECRET": "${{ secrets[steps.site.outputs.secret] }}",
            # The names the site gives, one secret at a time; never the whole secrets context.
            "SMOKE_USER_EMAIL": "${{ secrets[steps.site.outputs.email_secret] }}",
            "SMOKE_USER_PASSWORD": "${{ secrets[steps.site.outputs.password_secret] }}",
        })

    def test_only_the_test_step_is_given_a_secret(self):
        for workflow_name, job in (("maintenance-gate.yml", "smoke"), ("smoke-production.yml", "smoke")):
            for s in workflow(workflow_name)["jobs"][job]["steps"]:
                given = [k for k, v in (s.get("env") or {}).items() if "secrets" in str(v) and k != "HAS_SECRET"]
                if s.get("name") == "Run the smoke tests":
                    self.assertIn("SMOKE_USER_PASSWORD", given)
                else:
                    self.assertEqual(given, [], s.get("name"))
        production = step("smoke-production.yml", "smoke", "Run the smoke tests")["env"]
        # After a deploy, the deployed site's names; on the daily run, the ones the policy step found.
        self.assertEqual(production["SMOKE_USER_EMAIL"],
                         "${{ secrets[steps.site.outputs.email_secret || steps.policy.outputs.email_secret] }}")
        self.assertEqual(production["SMOKE_USER_PASSWORD"],
                         "${{ secrets[steps.site.outputs.password_secret || steps.policy.outputs.password_secret] }}")
        self.assertNotIn("BYPASS_SECRET", production)

    def test_no_step_is_given_every_secret_at_once(self):
        """A secret is read by name, `secrets[name]` or `secrets.NAME`, never as the whole context."""
        for name, data in every_workflow().items():
            for expression in re.findall(r"\$\{\{(.*?)\}\}", json.dumps(data)):
                with self.subTest(workflow=name, expression=expression.strip()):
                    self.assertNotRegex(expression, r"(?<![\w.])secrets(?![\w.\[])")
                    self.assertNotIn("toJSON(secrets", expression.replace(" ", ""))

    def test_steps_run_in_order(self):
        """Nothing is installed or run before the secret check has passed."""
        names = [s.get("name") or s.get("uses") or s.get("run") for s in self.job["steps"]]
        order = ["Read the policy", "Wait for the preview of this commit", "Find the site for this preview",
                 "Check this is a preview, and its bypass secret is set", "Run the smoke tests"]
        self.assertEqual([n for n in names if n in order], order)
        self.assertEqual(names[-2:], ["Run the smoke tests", "Pass on what the sign-in check reported"])
        # Between the checkout and the secret check there are only those steps.
        checked = names.index("Check this is a preview, and its bypass secret is set")
        self.assertEqual(names[1:checked + 1], order[:4])
        self.assertTrue(any("npm ci" in n for n in names[checked + 1:]))


class AutoMerge(unittest.TestCase):
    wf = workflow("dependabot-automerge.yml")
    job = wf["jobs"]["automerge"]

    def test_runs_only_for_dependabots_pull_requests(self):
        self.assertEqual(set(self.wf["on"]), {"pull_request_target", "issues", "schedule", "workflow_dispatch"})
        self.assertEqual(self.wf["on"]["issues"], {"types": ["closed"]})
        # On the other events there is no pull request, so this is false.
        self.assertEqual(self.job["if"], "github.event.pull_request.user.login == 'dependabot[bot]'")

    def test_looking_again_can_repeat_runs_and_nothing_else(self):
        rearm = self.wf["jobs"]["rearm"]
        self.assertEqual(rearm["permissions"],
                         {"actions": "write", "contents": "read", "issues": "read", "pull-requests": "read"})
        condition = " ".join(rearm["if"].split())
        self.assertEqual(condition, "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || "
                         "(github.event_name == 'issues' && contains(github.event.issue.labels.*.name, 'freeze-updates'))")
        (checkout,) = checkouts(rearm)
        self.assertEqual(checkout["with"], {"persist-credentials": False, "sparse-checkout": POLICY_FILES})

    def test_has_only_what_switching_auto_merge_needs(self):
        self.assertEqual(self.job["permissions"], {"contents": "write", "pull-requests": "write", "issues": "read"})

    def test_reads_the_policy_from_the_default_branch_not_the_update(self):
        (checkout,) = checkouts(self.job)
        self.assertNotIn("ref", checkout["with"])  # pull_request_target checks out the base branch
        self.assertEqual(checkout["with"]["sparse-checkout"], POLICY_FILES)

    def test_is_told_who_and_what_from_the_event(self):
        env = step("dependabot-automerge.yml", "automerge", "Switch auto-merge on or off")["env"]
        self.assertEqual(env["ACTOR"], "${{ github.actor }}")
        self.assertEqual(env["ACTION"], "${{ github.event.action }}")
        self.assertEqual(env["HEAD_SHA"], PR_HEAD)
        self.assertEqual(env["PR"], "${{ github.event.pull_request.number }}")
        self.assertEqual(env["BASE_REF"], "${{ github.event.pull_request.base.ref }}")
        self.assertEqual(env["DEFAULT_BRANCH"], DEFAULT_BRANCH)

    def test_runs_one_at_a_time_and_is_never_cut_short(self):
        """Cut short between switching on and the second look, it could leave auto-merge on."""
        self.assertIs(self.wf["concurrency"]["cancel-in-progress"], False)


class Production(unittest.TestCase):
    wf = workflow("smoke-production.yml")
    jobs = wf["jobs"]

    def test_two_sites_deployed_by_one_commit_do_not_cancel_each_other(self):
        concurrency = self.jobs["smoke"]["concurrency"]
        self.assertIs(concurrency["cancel-in-progress"], True)
        self.assertEqual(
            concurrency["group"],
            "smoke-production-${{ github.event.deployment.environment }}-${{ github.event.deployment.sha || github.event_name }}")

    def test_runs_after_a_deploy_daily_and_by_hand(self):
        self.assertEqual(set(self.wf["on"]), {"deployment_status", "schedule", "workflow_dispatch"})

    def test_handles_a_production_deploy_that_succeeded_or_failed(self):
        condition = " ".join(self.jobs["smoke"]["if"].split())
        event = ("github.event_name != 'deployment_status' || "
                 "(startsWith(github.event.deployment.environment, 'Production') && "
                 """contains(fromJSON('["success", "failure", "error"]'), github.event.deployment_status.state))""")
        # Skipped only when the policy says there is no host: unreadable, it runs and fails.
        self.assertEqual(condition, f"always() && needs.site.outputs.host != 'false' && ({event})")
        self.assertEqual(self.jobs["smoke"]["needs"], "site")
        site = self.jobs["site"]
        self.assertEqual(" ".join(site["if"].split()), event)
        self.assertEqual(site["permissions"], {"contents": "read"})
        self.assertEqual(site["outputs"], {"host": "${{ steps.host.outputs.host }}"})

    def test_the_site_job_reads_whether_the_policy_names_a_host(self):
        import subprocess, tempfile
        run = step("smoke-production.yml", "site", "See whether the policy names a host")["run"]
        for text, expected in (("host: {provider: vercel}\n", "host=true\n"), ("manifests: []\n", "host=false\n")):
            with tempfile.TemporaryDirectory() as folder:
                os.makedirs(os.path.join(folder, ".github", "maintenance"))
                with open(os.path.join(folder, ".github", "maintenance", "policy.yml"), "w") as f:
                    f.write(text)
                os.makedirs(os.path.join(folder, ".github", "scripts"))
                shutil.copy(os.path.join(ROOT, ".github", "scripts", "policy.rb"), os.path.join(folder, ".github", "scripts"))
                out = os.path.join(folder, "out")
                subprocess.run(["bash", "-e", "-c", run], cwd=folder, check=True, env=dict(os.environ, GITHUB_OUTPUT=out))
                with open(out) as f:
                    self.assertEqual(f.read(), expected)

    def test_a_failed_build_stops_the_job_before_anything_is_installed(self):
        steps = self.jobs["smoke"]["steps"]
        names = [s.get("name") or s.get("uses") or s.get("run") for s in steps]
        built = names.index("Stop if the deployment failed to build")
        self.assertEqual(steps[built]["id"], "built")
        self.assertEqual(steps[built]["if"], "github.event_name == 'deployment_status'")
        self.assertEqual(steps[built]["env"], {
            "GH_TOKEN": "${{ github.token }}", "GH_REPO": "${{ github.repository }}",
            "STATE": "${{ github.event.deployment_status.state }}", "SHA": "${{ github.event.deployment.sha }}",
            "BRANCH": "${{ github.event.repository.default_branch }}"})
        self.assertLess(names.index("Find the site that was deployed"), built)
        # Everything that installs or tests comes after it and runs only if all before it passed.
        for word in ("setup-node", "npm ci", "playwright", "Run the smoke tests"):
            self.assertTrue(all(word not in n for n in names[:built]), word)
        for later in steps[built + 1:]:
            if later.get("name") in ("Open, update or close the freeze-updates issue", "Report what the sign-in check could not do"):
                self.assertEqual(later["if"], "success() || failure()")
            else:
                self.assertNotIn("if", later, later)
        self.assertEqual(self.jobs["smoke"]["outputs"]["reason"], "${{ steps.built.outcome == 'failure' && 'build' || 'tests' }}")

    def test_reporting_on_the_sign_in_check_cannot_start_the_recovery(self):
        """A failed step fails the job, and a failed job freezes releases."""
        report = step("smoke-production.yml", "smoke", "Report what the sign-in check could not do")
        self.assertIs(report["continue-on-error"], True)
        self.assertNotIn("id", report)  # so no output or outcome of it is read anywhere

    def test_the_site_under_test_has_both_sign_in_checks(self):
        (site,) = load_yaml(POLICY)["sites"]
        self.assertEqual(site["signIn"]["provider"], "clerk")
        self.assertIn(site["signIn"]["mode"], ("advisory", "required"))
        self.assertEqual((site["signIn"]["emailSecret"], site["signIn"]["passwordSecret"]),
                         ("SMOKE_USER_EMAIL", "SMOKE_USER_PASSWORD"))
        self.assertTrue(os.path.exists(os.path.join(ROOT, "tests", "smoke", "providers", "clerk.js")))
        signed = [c for c in site["checks"] if c.get("signedIn")]
        self.assertEqual([(c["path"], c["method"], c["status"], c["contains"]) for c in signed],
                         [("/api/entries", "POST", 400, "Name is required")])
        refused = [c for c in site["checks"] if c.get("headers", {}).get("Authorization")]
        self.assertEqual([(c["path"], c["status"]) for c in refused], [("/api/entries", 401)])

    def test_an_incident_is_recorded_first_and_cannot_stop_the_freeze_or_the_revert(self):
        steps = self.jobs["recover"]["steps"]
        names = [s.get("name") for s in steps]
        record = steps[names.index("Record the incident if no issue is open")]
        self.assertEqual((record["id"], record["continue-on-error"]), ("record", True))
        # The issue is what stops auto-merge being switched on, so it comes before auto-merge is switched off.
        self.assertEqual(names[:2], ["Record the incident if no issue is open", "Freeze releases"])
        self.assertLess(names.index("Freeze releases"), names.index("Revert the update"))
        revert = steps[names.index("Revert the update")]
        self.assertEqual(revert["env"]["ISSUE"], "${{ needs.smoke.outputs.issue || steps.record.outputs.number }}")
        self.assertEqual(revert["env"]["REASON"], "${{ needs.smoke.outputs.reason }}")
        self.assertEqual(record["env"]["EVENT"], "${{ github.event_name }}")
        last = steps[-1]
        self.assertEqual(last["name"], "Fail if releases could not be frozen")
        self.assertEqual(last["if"], "always() && (steps.freeze.outcome == 'failure' || steps.record.outcome == 'failure')")
        self.assertEqual(last["env"], {"FREEZE": "${{ steps.freeze.outcome }}", "RECORD": "${{ steps.record.outcome }}"})

    def test_recovery_follows_a_failed_test_even_though_the_job_failed(self):
        recover = self.jobs["recover"]
        self.assertEqual(recover["needs"], "smoke")
        self.assertEqual(recover["if"], "always() && needs.smoke.result == 'failure'")

    def test_only_a_failed_deploy_is_reverted(self):
        self.assertEqual(self.jobs["smoke"]["outputs"]["revert"],
                         "${{ github.event_name == 'deployment_status' && "
                         "(steps.test.outcome == 'failure' || steps.built.outcome == 'failure') }}")
        steps = self.jobs["recover"]["steps"]
        revert = [s for s in steps if s.get("name") == "Revert the update"]
        self.assertEqual(len(revert), 1)
        self.assertEqual(revert[0]["if"], "needs.smoke.outputs.revert == 'true'")
        names = [s.get("name") for s in steps]
        self.assertLess(names.index("Freeze releases"), names.index("Revert the update"))


class PipelineChecks(unittest.TestCase):
    wf = workflow("maintenance-ci.yml")
    jobs = wf["jobs"]

    def test_runs_the_pull_requests_own_copy_with_no_secrets(self):
        self.assertIn("pull_request", self.wf["on"])
        self.assertNotIn("pull_request_target", self.wf["on"])
        self.assertNotIn("secrets", json.dumps(self.wf))
        self.assertEqual(self.jobs["changes"]["permissions"], {"pull-requests": "read"})
        for name in ("tests", "lint"):
            self.assertEqual(self.jobs[name]["permissions"], {"contents": "read"})

    def test_runs_on_every_pull_request_so_it_can_be_required(self):
        trigger = self.wf["on"]["pull_request"] or {}
        self.assertEqual(set(trigger) - {"types"}, set())  # no path or branch filter
        # "edited" as well: retargeting a pull request changes what it changes.
        self.assertTrue({"opened", "synchronize", "reopened", "edited"} <= set(trigger["types"]))

    def test_its_one_result_always_reports(self):
        result = self.jobs["result"]
        self.assertEqual(result["name"], "maintenance-ci")
        self.assertEqual(result["if"], "always()")
        self.assertEqual(set(result["needs"]), {"changes", "tests", "lint"})
        self.assertEqual(result["permissions"], {})
        self.assertEqual(step("maintenance-ci.yml", "result", "Report the result")["env"], {
            "CHANGES": "${{ needs.changes.result }}",
            "PIPELINE": "${{ needs.changes.outputs.pipeline }}",
            "TESTS": "${{ needs.tests.result }}",
            "LINT": "${{ needs.lint.result }}",
        })

    def test_tests_and_lint_run_when_the_pipeline_changed(self):
        self.assertEqual(self.jobs["changes"]["outputs"], {"pipeline": "${{ steps.changed.outputs.pipeline }}"})
        self.assertEqual(step("maintenance-ci.yml", "changes", "See whether the pipeline changed")["id"], "changed")
        for name in ("tests", "lint"):
            self.assertEqual(self.jobs[name]["needs"], "changes")
            self.assertEqual(self.jobs[name]["if"], "needs.changes.outputs.pipeline == 'true'")


class Settings(unittest.TestCase):
    """The files that have to agree with each other."""

    def test_auto_merge_counts_only_github_actions_checks(self):
        switch = step("dependabot-automerge.yml", "automerge", "Switch auto-merge on or off")["run"]
        self.assertIn(f"select(.integration_id == {ACTIONS})", switch)

    def test_the_policy_names_the_checks_and_the_files_an_update_may_change(self):
        self.assertTrue(POLICY_DATA["ci_checks"])
        self.assertTrue(POLICY_DATA["manifests"])

    @unittest.skipUnless(IN_TOOLKIT, "a repository's own policy is its own")
    def test_the_example_policy_has_the_same_settings_and_leaves_the_fix_loop_off(self):
        example = load_yaml(os.path.join(ROOT, ".github", "maintenance", "policy.yml"))
        self.assertEqual(sorted(example), ["ci_checks", "host", "manifests", "node", "required_check", "sites"])
        self.assertEqual(example["required_check"], REQUIRED)


class PolicyReader(unittest.TestCase):
    """Every workflow reads the policy through one script, kept with the other scripts."""
    READER = "ruby .github/scripts/policy.rb "

    def test_no_workflow_parses_the_policy_itself(self):
        for name in sorted(os.listdir(WORKFLOWS)):
            with open(os.path.join(WORKFLOWS, name)) as f:
                text = f.read()
            with self.subTest(name):
                self.assertNotIn("ruby -ryaml", text)
                self.assertNotIn("YAML.", text)

    def test_the_reader_arrives_with_the_policy_and_from_the_default_branch(self):
        """Every job that reads the policy checks out both folders, the policy's and the
        reader's, and outside maintenance-ci none of them has the pull request's files."""
        for name in sorted(os.listdir(WORKFLOWS)):
            if name == "maintenance-ci.yml":
                continue
            for job_name, job in workflow(name)["jobs"].items():
                if not any(self.READER in s.get("run", "") for s in job.get("steps", [])):
                    continue
                with self.subTest(f"{name}: {job_name}"):
                    first = checkouts(job)[0]["with"]
                    # No ref is the default branch too: the events those jobs start on are never a pull request's.
                    self.assertEqual(first.get("ref", DEFAULT_BRANCH), DEFAULT_BRANCH)
                    self.assertNotIn("path", first)
                    for needed in (".github/maintenance", ".github/scripts"):
                        self.assertIn(needed, first.get("sparse-checkout", needed).split())
                    # And it is that copy which runs: from the root, by this one path.
                    for s in job["steps"]:
                        if "policy.rb" in s.get("run", ""):
                            self.assertNotIn("working-directory", s)
                            self.assertEqual(s["run"].count("policy.rb"), s["run"].count(self.READER))

    def test_a_setting_it_does_not_know_fails(self):
        import subprocess
        done = subprocess.run(["ruby", os.path.join(ROOT, ".github", "scripts", "policy.rb"), "nonsense"], capture_output=True, text=True)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("unknown setting", done.stderr)


class Repair(unittest.TestCase):
    """The fix loop: which job holds what, and where its files come from."""
    wf = workflow("dependency-repair.yml")
    jobs = wf["jobs"]
    CLAUDE_STEP = "Claude proposes a fix"

    def test_starts_when_ci_finishes_or_the_owner_asks(self):
        self.assertEqual(self.wf["on"], {"workflow_run": {"workflows": ["Maintenance gate", "CI", "Dependency review"], "types": ["completed"]},
                                         "issue_comment": {"types": ["created"]}})
        # The first name must be the gate's own, and the loop reads its jobs by these names.
        self.assertEqual(workflow("maintenance-gate.yml")["name"], "Maintenance gate")
        self.assertIn("scope", workflow("maintenance-gate.yml")["jobs"])
        self.assertEqual(workflow("maintenance-gate.yml")["jobs"]["policy"]["name"], "policy / rules")
        text = step("dependency-repair.yml", "prepare", "Decide whether Claude is called")["run"]
        self.assertEqual(workflow("maintenance-gate.yml")["jobs"]["smoke"]["name"], "smoke / preview")
        step("maintenance-gate.yml", "smoke", "Run the smoke tests")
        for name in ("job scope", "job 'policy / rules'", '"smoke / preview"', '"Run the smoke tests"'):
            self.assertIn(name, text)
        condition = " ".join(self.jobs["prepare"]["if"].split())
        self.assertEqual(condition, "github.run_attempt == 1 && (github.event_name == 'workflow_run' || "
                         "(github.event.issue.pull_request && contains(github.event.comment.body, '@claude') && "
                         "github.event.comment.author_association == 'OWNER'))")

    def test_runs_one_at_a_time_and_is_never_cut_short(self):
        self.assertEqual(self.wf["concurrency"], {
            "group": "dependency-repair-${{ (github.event_name == 'issue_comment' && !(contains(github.event.comment.body, '@claude') && github.event.comment.author_association == 'OWNER')) && github.run_id || github.event.workflow_run.pull_requests[0].number || github.event.workflow_run.head_branch || github.event.issue.number }}",
            "cancel-in-progress": False})

    def test_only_claudes_step_is_given_its_sign_in(self):
        with open(os.path.join(WORKFLOWS, "dependency-repair.yml")) as f:
            self.assertEqual(f.read().count("secrets."), 1)
        claude = step("dependency-repair.yml", "claude", self.CLAUDE_STEP)
        self.assertEqual(claude["with"]["claude_code_oauth_token"], "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}")
        self.assertNotIn("github_token", claude["with"])  # so it acts as Claude's own app

    def test_claudes_job_can_write_nothing_with_the_workflows_token(self):
        self.assertEqual(self.jobs["claude"]["permissions"],
                         {"contents": "read", "actions": "read", "pull-requests": "read", "id-token": "write"})
        (checkout,) = checkouts(self.jobs["claude"])
        self.assertIs(checkout["with"]["persist-credentials"], False)
        self.assertEqual(checkout["with"]["ref"], "${{ needs.prepare.outputs.head_ref }}")

    def test_claude_runs_only_when_the_first_job_says_so(self):
        self.assertEqual(self.jobs["claude"]["needs"], "prepare")
        # Never on a re-run, which would skip the job that counts attempts.
        # A comment starts Claude only for the repository's owner, checked on this job too.
        self.assertEqual(" ".join(self.jobs["claude"]["if"].split()),
                         "needs.prepare.outputs.go == 'true' && github.run_attempt == 1 && "
                         "(github.event_name != 'issue_comment' || github.event.comment.author_association == 'OWNER')")
        self.assertEqual(self.jobs["report"]["if"],
                         "always() && needs.prepare.outputs.go == 'true' && github.run_attempt == 1")

    def test_claude_has_no_shell_and_no_network_and_commits_through_the_api(self):
        claude = step("dependency-repair.yml", "claude", self.CLAUDE_STEP)
        args = claude["with"]["claude_args"]
        allowed = re.search(r'--allowedTools "([^"]*)"', args).group(1).split(",")
        self.assertEqual(allowed, ["Read", "Grep", "Glob", "${{ needs.prepare.outputs.edits }}",
                                   "mcp__github_file_ops__commit_files"])
        denied = re.search(r'--disallowedTools "([^"]*)"', args).group(1).split(",")
        for tool in ("Bash", "Write", "WebFetch", "WebSearch", "mcp__github_file_ops__delete_files"):
            self.assertIn(tool, denied)
        # Kept from where the runner holds the job's secrets.
        for place in ("Read(//proc/**)", "Read(//home/runner/work/_temp/**)", "Edit(**/node_modules/**)"):
            self.assertIn(place, denied)
        self.assertIn("--max-turns", args)
        # Whatever no rule allows is denied, not put to a review.
        self.assertIn("--permission-mode default", args)
        self.assertIs(claude["with"]["use_commit_signing"], True)
        self.assertEqual(claude["with"]["allowed_bots"], "dependabot[bot],claude[bot]")
        self.assertEqual(claude["env"], {"CLAUDE_BRANCH": "${{ needs.prepare.outputs.head_ref }}"})

    def test_the_policy_and_the_prompt_come_from_the_default_branch(self):
        (checkout,) = checkouts(self.jobs["prepare"])
        self.assertEqual(checkout["with"], {"ref": DEFAULT_BRANCH, "persist-credentials": False,
                                            "sparse-checkout": POLICY_FILES})
        self.assertEqual(step("dependency-repair.yml", "claude", self.CLAUDE_STEP)["with"]["prompt"],
                         "${{ needs.prepare.outputs.prompt }}")
        self.assertTrue(os.path.exists(os.path.join(ROOT, ".github", "maintenance", "repair-prompt.md")))

    def test_the_first_job_is_told_what_happened_from_the_event(self):
        env = step("dependency-repair.yml", "prepare", "Decide whether Claude is called")["env"]
        self.assertEqual(env["RUN_SHA"], "${{ github.event.workflow_run.head_sha }}")
        self.assertEqual(env["RUN_EVENT"], "${{ github.event.workflow_run.event }}")
        self.assertEqual(env["COMMENT_PR"], "${{ github.event.issue.number }}")

    def test_the_policy_allows_fixes_under_api_only(self):
        self.assertEqual(POLICY_DATA["repair"], {"paths": ["api/**"], "max_attempts": 3})


if __name__ == "__main__":
    unittest.main()
