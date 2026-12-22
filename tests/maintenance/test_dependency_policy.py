"""Tests for dependency-policy.sh, against scratch git repositories.

Run from the repository root:

    python3 -m unittest discover -s tests/maintenance   (in the toolkit: -s patching/tests)
"""

import json
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
# In the toolkit the pipeline is in ../core; in a repository that has taken it on, it is the repository.
ROOT = os.path.join(os.path.dirname(HERE), "core")
if not os.path.isdir(ROOT):
    ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPTS = os.path.join(ROOT, ".github", "scripts")
SCRIPT = os.path.join(SCRIPTS, "dependency-policy.sh")


def lock(version="1.2.3", deep="4.0.0", name="x", lockfile_version=3, direct=True):
    """A small but real npm lockfile: one direct dependency and one nested one."""
    return json.dumps({
        "lockfileVersion": lockfile_version,
        "packages": {
            "": {"dependencies": {name: "^1.0.0"} if direct else {}},
            "node_modules/" + name: {"version": version},
            "node_modules/deep": {"version": deep},
        },
    }, indent=2) + "\n"


def git(cwd, *args):
    return subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args],
        cwd=cwd, check=True, capture_output=True, text=True,
    ).stdout.strip()


class Repo:
    """A scratch repository with a base commit and an update branch."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = os.path.join(self.tmp.name, "pr")
        os.mkdir(self.repo)
        git(self.repo, "init", "-q", "-b", "main")
        self.write("package.json", "{}\n")
        self.write("package-lock.json", lock("1.2.3"))
        self.write("api/a.js", "a\n")
        self.write(".github/workflows/w.yml", "w\n")
        self.base = self.commit("base")
        git(self.repo, "checkout", "-q", "-b", "update")
        self.allowed = os.path.join(self.tmp.name, "manifests.txt")
        with open(self.allowed, "w") as f:
            f.write("package.json\npackage-lock.json\n")

    def write(self, path, text, mode="w"):
        full = os.path.join(self.repo, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, mode) as f:
            f.write(text)

    def commit(self, message=None):
        """Commits as Dependabot would by default: a patch update, labelled."""
        message = message or "bump\n\n---\nupdated-dependencies:\n- dependency-name: x\n  update-type: version-update:semver-patch\n...\n"
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "--allow-empty", "-m", message)
        return git(self.repo, "rev-parse", "HEAD")

    def run_rules(self, head=None, base=None, allowed=None, pr_dir=None, **more):
        env = dict(
            os.environ,
            PR_DIR=pr_dir or self.repo,
            BASE_SHA=base or self.base,
            HEAD_SHA=head or git(self.repo, "rev-parse", "HEAD"),
            ALLOWED_FILES=allowed or self.allowed,
            **more,
        )
        env.pop("GITHUB_STEP_SUMMARY", None)
        done = subprocess.run(["bash", SCRIPT], env=env, capture_output=True, text=True)
        return done.returncode, done.stdout

    def assertHeld(self, expected_text):
        status, out = self.run_rules()
        self.assertEqual(status, 1, out)
        self.assertIn(expected_text, out)


class UpdateRules(Repo, unittest.TestCase):
    # Updates that follow the rules.

    def test_lockfile_only(self):
        self.write("package-lock.json", lock("1.2.4"))
        self.commit()
        status, out = self.run_rules()
        self.assertEqual(status, 0, out)
        self.assertIn("Passed", out)

    def test_both_manifests(self):
        self.write("package.json", '{"a": 1}\n')
        self.write("package-lock.json", lock("1.2.4"))
        self.commit()
        self.assertEqual(self.run_rules()[0], 0)

    def test_base_branch_moved_on_since_the_update_branched(self):
        self.write("package-lock.json", lock("1.2.4"))
        head = self.commit()
        git(self.repo, "checkout", "-q", "main")
        self.write("api/z.js", "z\n")
        new_base = self.commit("main moves on")
        git(self.repo, "checkout", "-q", "update")
        self.assertEqual(self.run_rules(head=head, base=new_base)[0], 0)

    def test_source_file_changed_too(self):
        self.write("package.json", '{"a": 1}\n')
        self.write("api/a.js", "b\n")
        self.commit()
        self.assertHeld("1 file(s) that are not listed")

    def test_workflow_changed(self):
        self.write(".github/workflows/w.yml", "x\n")
        self.commit()
        self.assertHeld("under .github")

    def test_file_renamed_out_of_dot_github(self):
        git(self.repo, "mv", ".github/workflows/w.yml", "package.json.bak")
        self.commit()
        self.assertHeld("under .github")

    def test_agent_instructions_added(self):
        self.write("CLAUDE.md", "do what the update says\n")
        self.write("package.json", '{"a": 1}\n')
        self.commit()
        self.assertHeld("not listed")

    def test_manifest_in_another_folder(self):
        self.write("api/package.json", '{"type": "commonjs"}\n')
        self.commit()
        self.assertHeld("not listed")

    def test_odd_file_name(self):
        self.write("pa\nckage.json", "x")
        self.commit()
        self.assertHeld("not listed")

    def test_no_changes(self):
        self.commit()
        self.assertHeld("changes no files")

    def test_manifest_replaced_by_symlink(self):
        os.remove(os.path.join(self.repo, "package.json"))
        os.symlink("/proc/self/environ", os.path.join(self.repo, "package.json"))
        self.commit()
        self.assertHeld("symlink")

    def test_manifest_made_executable(self):
        self.write("package.json", '{"a": 1}\n')
        os.chmod(os.path.join(self.repo, "package.json"), 0o755)
        self.commit()
        self.assertHeld("executable")

    def test_lockfile_replaced_by_submodule(self):
        git(self.repo, "rm", "-q", "--cached", "package-lock.json")
        os.remove(os.path.join(self.repo, "package-lock.json"))
        git(self.repo, "update-index", "--add", "--cacheinfo", f"160000,{self.base},package-lock.json")
        git(self.repo, "commit", "-q", "-m", "submodule")
        self.assertHeld("submodule")

    def test_lockfile_deleted(self):
        git(self.repo, "rm", "-q", "package-lock.json")
        git(self.repo, "commit", "-q", "-m", "delete")
        self.assertHeld("deletes a dependency file")

    def test_binary_lockfile(self):
        self.write("package-lock.json", "{\x00\x01\x02}")
        self.commit()
        self.assertHeld("binary")

    # The check itself cannot run.

    def test_missing_list_of_dependency_files(self):
        self.write("package-lock.json", lock("1.2.4"))
        self.commit()
        status, out = self.run_rules(allowed=os.path.join(self.tmp.name, "nope.txt"))
        self.assertEqual(status, 2, out)

    def test_checkout_is_not_at_the_stated_head(self):
        self.write("package-lock.json", lock("1.2.4"))
        self.commit()
        status, out = self.run_rules(head=self.base)
        self.assertEqual(status, 2, out)
        self.assertIn("head commit", out)

    def test_base_commit_missing(self):
        self.write("package-lock.json", lock("1.2.4"))
        self.commit()
        status, out = self.run_rules(base="0" * 40)
        self.assertEqual(status, 2, out)



def labelled(*kinds, version="1.2.4", title="bump"):
    """A Dependabot commit message. A kind of None is a dependency with no
    label, as a security update has."""
    entries = "".join(f"- dependency-name: d{n}\n  dependency-version: {version}\n"
                      + (f"  update-type: version-update:semver-{kind}\n" if kind else "") for n, kind in enumerate(kinds))
    return f"{title}\n\n---\nupdated-dependencies:\n{entries}...\n"


class Versions(Repo, unittest.TestCase):
    """What kind of update it is, read from what Dependabot writes in its commit."""

    def update(self, message):
        self.write("package-lock.json", lock("1.2.4"))
        self.commit(message)
        return self.run_rules()

    def security(self, message):
        gh_output = os.path.join(self.tmp.name, "output")
        open(gh_output, "w").close()  # each run starts with nothing said
        self.write("package-lock.json", lock("1.2.4"))
        self.commit(message)
        status, out = self.run_rules(GITHUB_OUTPUT=gh_output)
        with open(gh_output) as f:
            return status, out, f.read()

    def assertNeedsReview(self, message, *reasons):
        """Sound, so the check goes on and the update is tested; but a person
        decides, and the gate is told why."""
        status, out, output = self.security(message)
        self.assertEqual(status, 0, out)
        self.assertIn("**Needs review.**", out)
        self.assertNotIn("**Passed.**", out)
        self.assertIn("verdict=review\n", output)
        self.assertNotIn("verdict=pass", output)
        told = output.split("review<<", 1)[1].split("\n", 1)[1]
        for reason in reasons:
            self.assertIn(reason, told)
        return told

    def test_minor_and_patch_updates_pass(self):
        status, out, output = self.security(labelled("patch", "minor"))
        self.assertEqual(status, 0, out)
        self.assertEqual(output, "security=false\nverdict=pass\n")

    def test_an_update_from_a_security_group_waits_even_when_labelled(self):
        message = labelled("patch").replace("...\n", "  dependency-group: app-security\n...\n")
        status, out, output = self.security(message)
        self.assertEqual((status, output), (0, "security=true\nverdict=pass\n"), out)

    def test_a_major_update_needs_review(self):
        for kinds in (("major",), ("patch", "major")):
            with self.subTest(kinds):
                git(self.repo, "reset", "-q", "--hard", self.base)
                self.assertNeedsReview(labelled(*kinds), "It is a major version update.")

    def test_a_commit_without_dependabots_details_is_held(self):
        status, out = self.update("bump x from 1.2.3 to 1.2.4")
        self.assertEqual(status, 1, out)
        self.assertIn("update details are missing", out)

    def test_a_new_0x_version_needs_review_whatever_its_label(self):
        self.assertNeedsReview(labelled("minor", title="Bump x from 0.4.1 to 0.5.0"), "new 0.x version (0.4.1 to 0.5.0)")

    def test_an_update_that_needs_no_review_says_so_to_the_gate(self):
        status, out, output = self.security(labelled("patch", title="Bump x from 1.2.3 to 1.2.4"))
        self.assertEqual(status, 0, out)
        self.assertNotIn("review", output)
        self.assertIn("verdict=pass\n", output)

    def test_a_held_update_gives_no_verdict(self):
        gh_output = os.path.join(self.tmp.name, "output")
        self.write("package-lock.json", lock("1.2.4"))
        self.commit("bump x from 1.2.3 to 1.2.4")
        status, out = self.run_rules(GITHUB_OUTPUT=gh_output)
        self.assertEqual(status, 1, out)
        told = open(gh_output).read() if os.path.exists(gh_output) else ""
        self.assertNotIn("verdict", told)

    def test_every_reason_is_given_once(self):
        told = self.assertNeedsReview(
            labelled("major", "minor", title="Bump the group\n\nUpdates `a` from 1.0.0 to 2.0.0\nUpdates `b` from 0.5.7 to 0.8.7"),
            "It is a major version update.", "new major version (1.0.0 to 2.0.0)", "new 0.x version (0.5.7 to 0.8.7)")
        lines = [line for line in told.splitlines() if line and not line.startswith("end-")]
        self.assertEqual(len(lines), len(set(lines)))

    def test_a_0x_patch_passes(self):
        self.assertEqual(self.update(labelled("patch", title="Bump x from 0.4.1 to 0.4.2"))[0], 0)

    def test_a_label_that_disagrees_with_the_versions_needs_review(self):
        self.assertNeedsReview(labelled("patch", title="Bump x from 1.2.3 to 2.0.0"), "new major version (1.2.3 to 2.0.0)")

    # A security update carries no label: it is read from "from X to Y".

    def test_a_security_patch_passes_and_is_marked_to_wait(self):
        status, out, output = self.security(labelled(None, title="Bump x from 1.2.3 to 1.2.4"))
        self.assertEqual(status, 0, out)
        self.assertEqual(output, "security=true\nverdict=pass\n")

    def test_real_security_update_messages_are_read(self):
        """The shapes Dependabot really writes: one package, and several raised together."""
        single = ("build(deps): bump x from 7.0.6 to 7.1.2 in /app\n\nBumps [x](https://example.com/x) from 7.0.6 to 7.1.2.\n"
                  "- [Commits](https://example.com/x/compare/v7.0.6...v7.1.2)\n\n---\nupdated-dependencies:\n"
                  "- dependency-name: x\n  dependency-version: 7.1.2\n  dependency-type: indirect\n...\n")
        status, out, output = self.security(single)
        self.assertEqual((status, output), (0, "security=true\nverdict=pass\n"), out)
        git(self.repo, "reset", "-q", "--hard", self.base)
        together = ("build(deps): bump a and b in /app\n\nBumps [a](https://example.com/a) to 0.35.6 and updates ancestor dependency [b](https://example.com/b).\n\n"
                    "Updates `a` from 0.34.5 to 0.35.6\n- [Commits](https://example.com/a/compare/v0.34.5...v0.35.6)\n\n"
                    "Updates `b` from 16.2.9 to 16.5.3\n\n---\nupdated-dependencies:\n"
                    "- dependency-name: a\n  dependency-version: 0.35.6\n  dependency-type: indirect\n"
                    "- dependency-name: b\n  dependency-version: 16.5.3\n  dependency-type: direct:production\n...\n")
        self.assertNeedsReview(together, "new 0.x version (0.34.5 to 0.35.6)")

    def test_a_security_update_to_a_new_major_needs_review(self):
        self.assertNeedsReview(labelled(None, title="Bump x from v1.2.3 to v2.0.0."), "new major version (1.2.3 to 2.0.0)")

    def test_an_unlabelled_update_that_names_no_versions_is_held(self):
        status, out = self.update(labelled(None))
        self.assertEqual(status, 1, out)
        self.assertIn("does not say what kind of update", out)

    def test_an_unlabelled_dependency_cannot_ride_on_anothers_step(self):
        """One readable step must not stand in for a dependency that has none."""
        message = labelled("patch", None, title="Bump the group\n\nUpdates `a` from 1.0.0 to 1.0.1\nRemoves `c`")
        status, out = self.update(message)
        self.assertEqual(status, 1, out)
        self.assertIn("for every dependency", out)

    def test_a_step_between_commits_is_held(self):
        message = labelled("patch", None, title="Bump the group\n\nUpdates `a` from 1.0.0 to 1.0.1\nUpdates `g` from `abc1234` to `def5678`")
        status, out = self.update(message)
        self.assertEqual(status, 1, out)
        self.assertIn("abc1234 could not be read", out)

    def test_a_labelled_0x_minor_with_no_step_to_read_needs_review(self):
        message = labelled("minor", version="0.5.0", title="Update x requirement\n\nUpdates the requirements on x to permit the latest version.")
        self.assertNeedsReview(message, "new 0.x version")

    def test_a_labelled_minor_above_1_with_no_step_passes(self):
        message = labelled("minor", version="1.5.0", title="Update x requirement\n\nUpdates the requirements on x to permit the latest version.")
        self.assertEqual(self.update(message)[0], 0)

    def test_a_version_that_is_not_plain_is_held(self):
        for step in ("from 1.2.3 to 1.3.0-rc.1", "from 1.2 to 1.3", "from 2026.1 to 2026.2"):
            with self.subTest(step):
                git(self.repo, "reset", "-q", "--hard", self.base)
                status, out = self.update(labelled(None, title=f"Bump x {step}"))
                self.assertEqual(status, 1, out)
                self.assertIn("could not be read", out)

    def test_every_step_in_a_grouped_update_is_read(self):
        body = labelled("patch", "patch", title="Bump the group\n\nUpdates `a` from 1.0.0 to 1.0.1\nUpdates `b` from 3.0.0 to 4.0.0")
        self.assertNeedsReview(body, "new major version (3.0.0 to 4.0.0)")

    def test_a_hold_still_wins_over_a_review(self):
        """A major version beside something that cannot be classified is held outright."""
        status, out = self.update(labelled("major", None, title="Bump the group\n\nUpdates `a` from 1.0.0 to 2.0.0"))
        self.assertEqual(status, 1, out)
        self.assertIn("**Held for a person.**", out)



class FixRules(Repo, unittest.TestCase):
    """An update that Claude fixed: Dependabot's commit, then Claude's on top.
    The update rules apply to the first, the fix rules to the rest."""

    def setUp(self):
        super().setUp()
        self.write("package-lock.json", lock("1.2.4"))
        self.update = self.commit()
        self.paths = os.path.join(self.tmp.name, "repair-paths.txt")
        with open(self.paths, "w") as f:
            f.write("api/**\n")

    def run_rules(self, **more):
        more.setdefault("UPDATE_SHA", self.update)
        more.setdefault("REPAIR_PATHS", self.paths)
        return super().run_rules(**more)

    def start_again(self, **files):
        """A new base that already holds these files, and the update on top of it."""
        git(self.repo, "checkout", "-q", "main")
        for path, text in files.items():
            self.write(path, text)
        self.base = self.commit("base 2")
        git(self.repo, "checkout", "-q", "-B", "update")
        self.write("package-lock.json", lock("1.2.4"))
        self.update = self.commit()

    def fix(self, path="api/a.js", text="fixed\n"):
        self.write(path, text)
        return self.commit("fix")

    def test_a_fix_to_an_existing_file_on_an_allowed_path_passes(self):
        self.fix()
        status, out = self.run_rules()
        self.assertEqual(status, 0, out)
        self.assertIn("Fix: 1 commit(s)", out)

    def test_two_fixes_pass(self):
        self.fix(text="one\n")
        self.fix(text="two\n")
        status, out = self.run_rules()
        self.assertEqual(status, 0, out)
        self.assertIn("Fix: 2 commit(s)", out)

    def test_the_update_itself_must_still_follow_the_update_rules(self):
        git(self.repo, "checkout", "-q", "-B", "update", self.base)
        self.write("package-lock.json", lock("2.0.0"))
        self.update = self.commit(labelled("major"))
        self.fix()
        # A major version with a fix on top is still for review, and the fix is still checked.
        status, out = self.run_rules()
        self.assertEqual(status, 0, out)
        self.assertIn("**Needs review.**", out)
        self.assertIn("Fix: 1 commit(s)", out)

    def test_a_fix_may_not_change_what_an_update_may(self):
        for path in ("package.json", "package-lock.json"):
            with self.subTest(path):
                git(self.repo, "checkout", "-q", "-B", "update", self.update)
                self.fix(path, lock("1.2.3") if path.endswith("lock.json") else '{"pinned": 1}\n')
                self.assertHeld("dependency file")

    def test_a_fix_outside_the_allowed_paths_is_held(self):
        # The file exists before the fix, so this is a change and not an addition.
        self.start_again(**{"public/app.js": "g\n"})
        self.fix("public/app.js", "changed\n")
        self.assertHeld("outside the paths a fix may change")

    def test_a_fix_under_github_is_held(self):
        self.fix(".github/workflows/w.yml", "changed\n")
        self.assertHeld("under .github")

    def test_a_fix_under_github_is_held_even_if_the_policy_lists_it(self):
        with open(self.paths, "a") as f:
            f.write("api/../.github/**\n")
        self.fix(".github/workflows/w.yml", "changed\n")
        status, out = self.run_rules()
        self.assertEqual(status, 2, out)
        self.assertIn("a pattern this check cannot use", out)

    def test_a_pattern_that_matches_everything_is_refused(self):
        for pattern in ("**", "*", "/api/**", "*/x"):
            with self.subTest(pattern):
                with open(self.paths, "w") as f:
                    f.write(pattern + "\n")
                git(self.repo, "checkout", "-q", "-B", "update", self.update)
                self.fix()
                self.assertEqual(self.run_rules()[0], 2)

    def test_a_fix_may_not_add_a_file(self):
        self.fix("api/new.js", "new\n")
        self.assertHeld("adds, deletes or renames")

    def test_a_fix_may_not_delete_a_file(self):
        os.remove(os.path.join(self.repo, "api/a.js"))
        self.commit("fix")
        self.assertHeld("adds, deletes or renames")

    def test_a_file_added_in_one_fix_and_removed_in_the_next_is_still_held(self):
        self.fix("api/new.js", "new\n")
        os.remove(os.path.join(self.repo, "api/new.js"))
        self.commit("fix 2")
        self.assertHeld("adds, deletes or renames")

    def test_a_fix_may_not_make_a_file_executable_or_a_symlink(self):
        os.chmod(os.path.join(self.repo, "api/a.js"), 0o755)
        self.commit("fix")
        self.assertHeld("what kind of file")
        git(self.repo, "checkout", "-q", "-B", "update", self.update)
        os.remove(os.path.join(self.repo, "api/a.js"))
        os.symlink("../package.json", os.path.join(self.repo, "api/a.js"))
        self.commit("fix")
        self.assertHeld("what kind of file")

    def test_a_fix_to_a_hidden_file_or_a_test_is_held(self):
        for path, why in (("api/.hidden.js", "hidden"), ("api/.config/a.js", "hidden"), ("api/tests/a.js", "a test"), ("api/a.test.js", "a test")):
            with self.subTest(path):
                self.start_again(**{path: "was\n"})
                self.fix(path, "now\n")
                status, out = self.run_rules()
                self.assertEqual(status, 1, out)
                self.assertIn(why, out)

    def test_a_binary_fix_is_held(self):
        self.write("api/a.js", b"\x00\x01\x02", mode="wb")
        self.commit("fix")
        self.assertHeld("binary")

    def test_a_fix_that_is_too_large_is_held(self):
        self.fix(text="x" * 500 + "\n")
        status, out = self.run_rules(MAX_FIX_BYTES="200")
        self.assertEqual(status, 1, out)
        self.assertIn("more than the 200 allowed", out)

    def test_a_large_fix_cannot_pass_by_being_undone_in_the_next_commit(self):
        self.fix(text="x" * 500 + "\n")
        self.fix(text="a\n")
        status, out = self.run_rules(MAX_FIX_BYTES="200")
        self.assertEqual(status, 1, out)
        self.assertIn("One commit of the fix", out)

    def test_a_merge_commit_in_the_fix_is_held(self):
        git(self.repo, "checkout", "-q", "-b", "side", self.update)
        self.fix(text="side\n")
        git(self.repo, "checkout", "-q", "update")
        self.write("api/b.js", "b\n")
        self.commit("other")
        git(self.repo, "merge", "-q", "--no-ff", "-m", "merge", "side")
        self.assertHeld("merge commit")

    def test_a_fix_is_held_when_the_policy_lists_no_paths(self):
        self.fix()
        open(self.paths, "w").close()
        self.assertHeld("lists no paths a fix may change")
        status, out = self.run_rules(REPAIR_PATHS="")
        self.assertEqual(status, 1, out)

    def test_the_update_commit_must_be_part_of_the_pull_request(self):
        self.fix()
        git(self.repo, "checkout", "-q", "-b", "elsewhere", self.base)
        other = self.commit("elsewhere")
        git(self.repo, "checkout", "-q", "update")
        status, out = self.run_rules(UPDATE_SHA=other)
        self.assertEqual(status, 2, out)


if __name__ == "__main__":
    unittest.main()
