"""Shared helpers for testing the shell inside the workflows.

A test takes a step's `run:` text straight from the workflow file, and runs it
against a stand-in for `gh` that answers from fixtures. Nothing is copied, so
the tests fail when the workflow changes in a way that matters.

The stand-in applies each call's own `--jq` filter to the fixture with the
real `jq`, so a wrong filter in a workflow shows up here.
"""

import json
import os
import shutil
import stat
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
# This folder is tests/maintenance, so the pipeline's files are two folders up:
# the repository's root, or in the toolkit patching/core, which is laid out as
# a repository's root is.
ROOT = os.path.dirname(os.path.dirname(HERE))
IN_TOOLKIT = os.path.basename(ROOT) == "core" and os.path.isdir(os.path.join(os.path.dirname(ROOT), "examples"))
WORKFLOWS = os.path.join(ROOT, ".github", "workflows")
FIXTURES = os.path.join(HERE, "fixtures")
# The tests read their own policy, not the repository's, and a step's shell finds a copy at the path the
# workflows read, `.github/maintenance/policy.yml`, in its scratch directory.
POLICY = os.path.join(FIXTURES, "policy.yml")

FAIL = object()  # a route that makes `gh` exit non-zero, like a failed request

class Text(str):
    """An answer printed as it is, not as JSON: the URL `gh issue create` prints."""


class Pages(list):
    """An answer that comes in several pages, as a long list does from the
    API. Only a call with --paginate sees past the first."""


GH = r"""#!/usr/bin/env bash
# Stand-in for gh. Answers "<arguments>" from the routes file; the Nth call
# with the same arguments gets the Nth answer listed (the last one repeats).
# Like gh, it applies --jq to each page, and reads every page only with --paginate.
jqf=""; paginate=""; args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) jqf=$2; shift 2 ;;
    --jq=*) jqf=${1#--jq=}; shift ;;
    --paginate) paginate=1; shift ;;
    *) args+=("$1"); shift ;;
  esac
done
key="${args[*]}"
# Like gh, it needs a token, and a repository to act on.
if [ -z "${GH_TOKEN:-}" ] || [ -z "${GH_REPO:-}" ]; then echo "stand-in gh: GH_TOKEN and GH_REPO are not both set" >&2; exit 4; fi
printf '%s\n' "$key" >> "$GH_CALLS"
if [ -n "$paginate" ]; then printf '%s\n' "$key" >> "$GH_PAGINATED"; fi
nth=$(grep -cxF -- "$key" "$GH_CALLS")
answer=$(K="$key" WANT="$nth" awk -F'\t' '
  BEGIN { want = ENVIRON["WANT"] + 0 }
  $1 == ENVIRON["K"] { n++; a = $2; if (n == want) exit }
  END { print a }' "$GH_ROUTES")
if [ -z "$answer" ]; then echo "stand-in gh: no answer for: $key" >&2; exit 97; fi
if [ "$answer" = FAIL ]; then echo "stand-in gh: request failed" >&2; exit 1; fi
if [ -d "$answer" ]; then
  if [ -n "$paginate" ]; then pages=$(ls "$answer" | sort -n); else pages=1.json; fi
else
  pages=""
fi
for page in ${pages:-.}; do
  file="$answer"; [ "$page" = . ] || file="$answer/$page"
  if [ -n "$jqf" ]; then jq -rc "$jqf" "$file" || exit $?; else cat "$file"; fi
done
"""

NO_ANSWER = 97  # the stand-in's exit status for a call the test did not expect
STEP_SECONDS = 30  # no step under test should take longer; a loop that never ends fails here


def load_yaml(path):
    """A YAML file as Python data. Ruby reads it, as the workflows do."""
    out = subprocess.run(
        ["ruby", "-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.load_file(ARGV[0]))", path],
        check=True, capture_output=True, text=True,
    )
    return json.loads(out.stdout)


def step(workflow, job, name):
    """One step of a workflow, by its job and its `name:`."""
    steps = load_yaml(os.path.join(WORKFLOWS, workflow))["jobs"][job]["steps"]
    found = [s for s in steps if s.get("name") == name]
    if len(found) != 1:
        raise AssertionError(f'{workflow}: job {job} has {len(found)} steps named "{name}"')
    return found[0]


class GitHub:
    """A scratch directory with a stand-in `gh`, a record of its calls, and
    the files a step writes its outputs and summary to."""

    def __init__(self, test):
        tmp = tempfile.TemporaryDirectory()
        test.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.bin = os.path.join(self.dir, "bin")
        self.fixtures = os.path.join(self.dir, "fixtures")
        os.makedirs(self.bin)
        os.makedirs(self.fixtures)
        self.routes = os.path.join(self.dir, "routes")
        self.calls_file = os.path.join(self.dir, "calls")
        self.output_file = os.path.join(self.dir, "output")
        self.summary_file = os.path.join(self.dir, "summary")
        self.paginated_file = os.path.join(self.dir, "paginated")
        for path in (self.routes, self.calls_file, self.output_file, self.summary_file, self.paginated_file):
            open(path, "w").close()
        self.program("gh", GH)
        self.count = 0

    def program(self, name, text):
        """Put a program on the PATH the step runs with."""
        path = os.path.join(self.bin, name)
        with open(path, "w") as f:
            f.write(text)
        os.chmod(path, os.stat(path).st_mode | stat.S_IEXEC)

    def answer(self, arguments, *answers):
        """`gh <arguments>` returns each answer in turn: JSON data, Pages of
        it, or FAIL."""
        with open(self.routes, "a") as routes:
            for answer in answers:
                if answer is FAIL:
                    routes.write(f"{arguments}\tFAIL\n")
                    continue
                self.count += 1
                if isinstance(answer, Pages):
                    fixture = os.path.join(self.fixtures, str(self.count))
                    os.makedirs(fixture)
                    for number, page in enumerate(answer, 1):
                        with open(os.path.join(fixture, f"{number}.json"), "w") as f:
                            json.dump(page, f)
                elif isinstance(answer, Text):
                    fixture = os.path.join(self.fixtures, f"{self.count}.txt")
                    with open(fixture, "w") as f:
                        f.write(answer + "\n")
                else:
                    fixture = os.path.join(self.fixtures, f"{self.count}.json")
                    with open(fixture, "w") as f:
                        json.dump(answer, f)
                routes.write(f"{arguments}\t{fixture}\n")

    def run(self, step, cwd=None, **env):
        """Run a workflow step's shell as the runner does by default: bash -e.
        Returns its exit status and everything it printed.

        The variables given must be exactly the ones the step declares in its
        `env:`, so a variable renamed in the workflow, or one a test forgot,
        fails here. GH_TOKEN and GH_REPO are filled in, but only when the step
        declares them: without them the stand-in refuses, as gh would."""
        declared = set(step.get("env") or {})
        given = set(env)
        filled = {name: value for name, value in (("GH_TOKEN", "x"), ("GH_REPO", "o/r")) if name in declared}
        if given - declared:
            raise AssertionError(f"not in the step's env: {sorted(given - declared)}")
        if declared - given - set(filled):
            raise AssertionError(f"the step's env has more: {sorted(declared - given - set(filled))}")
        # A step reads the policy through the reader, as a checkout would have it.
        github = os.path.join(cwd or self.dir, ".github")
        if os.path.isdir(os.path.join(github, "maintenance")) and not os.path.exists(os.path.join(github, "scripts", "policy.rb")):
            os.makedirs(os.path.join(github, "scripts"), exist_ok=True)
            shutil.copy(os.path.join(ROOT, ".github", "scripts", "policy.rb"), os.path.join(github, "scripts"))
        # Only what a step is given, not whatever this machine has set.
        base = {k: os.environ[k] for k in ("HOME", "TMPDIR", "LANG", "LC_ALL") if k in os.environ}
        done = subprocess.run(
            ["bash", "--noprofile", "--norc", "-e", "-c", step["run"]],
            cwd=cwd or self.dir,
            env=dict(
                base,
                PATH=self.bin + os.pathsep + os.environ["PATH"],
                GH_ROUTES=self.routes, GH_CALLS=self.calls_file, GH_PAGINATED=self.paginated_file,
                GITHUB_OUTPUT=self.output_file, GITHUB_STEP_SUMMARY=self.summary_file,
                RUNNER_TEMP=self.dir,
                **filled, **env,
            ),
            capture_output=True, text=True, timeout=STEP_SECONDS,
        )
        return done.returncode, done.stdout + done.stderr

    @property
    def calls(self):
        with open(self.calls_file) as f:
            return f.read().splitlines()

    @property
    def paginated(self):
        """The calls that asked for every page."""
        with open(self.paginated_file) as f:
            return f.read().splitlines()

    @property
    def output_text(self):
        """Exactly what the step wrote to its outputs, line endings untouched."""
        with open(self.output_file, newline="") as f:
            return f.read()

    @property
    def outputs(self):
        with open(self.output_file) as f:
            return dict(line.split("=", 1) for line in f.read().splitlines() if "=" in line)


def commit(sha="abc", author="dependabot[bot]", committer="web-flow", verified=True, message="", parents=1):
    """A commit as the pull request commits API returns it."""
    return {
        "sha": sha,
        "author": {"login": author} if author else None,
        "committer": {"login": committer} if committer else None,
        "commit": {"verification": {"verified": verified}, "message": message},
        "parents": [{"sha": f"p{n}"} for n in range(parents)],
    }


def request_failed(test, status, out):
    """The step stopped because a request to GitHub failed, not because the
    test left a call unanswered or the script broke some other way."""
    test.assertNotIn(status, (0, NO_ANSWER), out)
    test.assertIn("stand-in gh: request failed", out)
    test.assertNotIn("stand-in gh: no answer", out)
