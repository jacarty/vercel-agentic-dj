import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ShowStreamWalker,
  eventsOfLine,
  followStream,
  lineKind,
  type EveEvent,
  type WalkStep,
} from "../lib/eve-stream.ts";

// A real stream recorded from `eve dev` on eve 1.21.0 (stream version 27):
// one four-track build, with trace details removed.
const recorded = readFileSync(
  new URL("./fixtures/eve-stream-v27.ndjson", import.meta.url),
  "utf8",
)
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as unknown);

function walk(events: EveEvent[]) {
  const walker = new ShowStreamWalker();
  const steps: WalkStep[] = [];
  for (const event of events) {
    const step = walker.step(event);
    if (step) steps.push(step);
  }
  return { walker, steps };
}

const slot = (n: number) => ({
  position: 9,
  trackUri: `spotify:track:${n}`,
  trackName: `Track ${n}`,
  artist: "Artist",
  intro: "An intro.",
});
const show = {
  title: "t",
  theme: "t",
  persona: "p",
  notes: "n",
  slots: [slot(1), slot(2)],
};
const requested = (callId: string, name: string, input: unknown = {}): EveEvent => ({
  type: "call.requested",
  data: { callId, capability: { kind: "tool", name }, input },
});
const settled = (callId: string, data: EveEvent["data"] = {}): EveEvent => ({
  type: "call.settled",
  data: { callId, outcome: "completed", ...data },
});

describe("a recorded version 27 stream", () => {
  const events = recorded.flatMap(eventsOfLine);

  it("holds events only on its fact lines", () => {
    assert.ok(recorded.some((line) => "progress" in (line as object)));
    assert.ok(recorded.some((line) => "$eve" in (line as object)));
    assert.deepEqual(eventsOfLine({ progress: { type: "content.delta" } }), []);
    assert.deepEqual(eventsOfLine({ $eve: "heartbeat" }), []);
    assert.ok(events.length > 20);
  });

  it("yields the build phases in order and ends on the show", () => {
    const { walker, steps } = walk(events);
    const phases = steps.flatMap((s) => (s.kind === "phase" ? [s.phase] : []));
    const deduped = phases.filter((p, i) => p !== phases[i - 1]);
    assert.deepEqual(deduped, [
      "Briefing the DJ…",
      "Consulting the playbook…",
      "Crate-digging…",
      "Consulting the playbook…",
      "Finalising the show…",
    ]);
    const found = steps.find((s) => s.kind === "show");
    assert.ok(found && found.kind === "show");
    assert.equal(found.show.slots.length, 4);
    assert.deepEqual(found.show.slots.map((s) => s.position), [1, 2, 3, 4]);
    // Two skills, four searches and the finalize.
    assert.equal(walker.toolCalls, 7);
    assert.equal(walker.lastFinalizeError, null);
  });

  it("is not read by the event names of the stream before it", () => {
    // What a reader keyed on the old names would have matched: nothing.
    const old = new Set(["action.result", "actions.requested", "turn.completed"]);
    assert.equal(events.filter((e) => old.has(e.type)).length, 0);
  });
});

describe("the reader's cursor and connection", () => {
  it("counts fact and progress lines, and not eve's own transport lines", () => {
    const stored = recorded.filter((line) => lineKind(line).kind === "stored").length;
    const transport = recorded.filter((line) => "$eve" in (line as object)).length;
    assert.ok(transport > 0);
    assert.equal(stored, recorded.length - transport);
    assert.equal(lineKind({ at: "t", facts: [] }).kind, "stored");
    assert.equal(lineKind({ progress: { type: "content.delta" } }).kind, "stored");
    assert.equal(lineKind({ $eve: "heartbeat" }).kind, "other");
    // Live output eve marks as its own is not a stored line, though it carries progress.
    assert.equal(lineKind({ $eve: "progress", progress: { type: "content.delta" } }).kind, "other");
    assert.equal(lineKind({ $eve: "something-new", facts: [] }).kind, "other");
  });

  it("tells a read that should be renewed from a session that has ended", () => {
    assert.equal(lineKind({ $eve: "stream.lease-ended" }).kind, "lease-ended");
    assert.equal(lineKind({ $eve: "stream.ended" }).kind, "ended");
    assert.deepEqual(lineKind({ $eve: "position", next: 12 }), { kind: "position", next: 12 });
    assert.equal(lineKind({ $eve: "position", next: "12" }).kind, "other");
    assert.equal(lineKind(null).kind, "other");
    assert.equal(lineKind("text").kind, "other");
  });
});

describe("reading a build over several connections", () => {
  const fact = (type: string) => ({ at: "t", facts: [{ type }] });
  const progress = { progress: { type: "content.delta" } };
  const heartbeat = { $eve: "heartbeat" };
  const leaseEnded = { $eve: "stream.lease-ended" };

  // A server holding `stored` lines, serving `perRead` of them per connection.
  function server(stored: unknown[], perRead: number, last: unknown = leaseEnded) {
    const opened: number[] = [];
    const open = async (startIndex: number) => {
      opened.push(startIndex);
      const lines = stored.slice(startIndex, startIndex + perRead);
      const done = startIndex + perRead >= stored.length;
      return (async function* () {
        yield heartbeat;
        yield* lines;
        yield done ? last : leaseEnded;
      })();
    };
    return { open, opened };
  }
  async function read(open: Parameters<typeof followStream>[0], maxReads = 20) {
    const types: string[] = [];
    const pauses: number[] = [];
    for await (const events of followStream(open, maxReads, async (ms) => void pauses.push(ms))) {
      types.push(...events.map((event) => event.type));
    }
    return { types, pauses };
  }

  it("comes back from its cursor, missing and repeating nothing", async () => {
    const stored = [fact("a"), progress, progress, fact("b"), progress, fact("c"), fact("d")];
    const { open, opened } = server(stored, 3, { $eve: "stream.ended" });
    const { types } = await read(open);
    assert.deepEqual(types, ["a", "b", "c", "d"]);
    // Progress lines move the cursor; heartbeats and lease records do not.
    assert.deepEqual(opened, [0, 3, 6]);
  });

  it("keeps its place when eve sends live output and positions of its own", async () => {
    // Line 0, then live output that is not stored, then a jump to line 5.
    const opened: number[] = [];
    const reads: unknown[][] = [
      [fact("a"), { $eve: "progress", progress: {} }, { $eve: "progress", progress: {} }, leaseEnded],
      [{ $eve: "position", next: 5 }, fact("b"), leaseEnded],
      [fact("c"), { $eve: "stream.ended" }],
    ];
    const open = async (startIndex: number) => {
      opened.push(startIndex);
      const lines = reads.shift() ?? [];
      return (async function* () {
        yield* lines;
      })();
    };
    assert.deepEqual((await read(open)).types, ["a", "b", "c"]);
    assert.deepEqual(opened, [0, 1, 6]);
  });

  it("stops when eve says the session has ended", async () => {
    const { open, opened } = server([fact("a")], 5, { $eve: "stream.ended" });
    assert.deepEqual((await read(open)).types, ["a"]);
    assert.deepEqual(opened, [0]);
  });

  it("stops when a read ends without eve asking for another", async () => {
    const open = async () =>
      (async function* () {
        yield fact("a");
      })();
    assert.deepEqual((await read(open)).types, ["a"]);
  });

  it("gives up after its allowance of connections, pausing after each empty one", async () => {
    let opened = 0;
    const open = async () => {
      opened++;
      return (async function* () {
        yield heartbeat;
        yield leaseEnded;
      })();
    };
    const { types, pauses } = await read(open, 4);
    assert.deepEqual(types, []);
    assert.equal(opened, 4);
    assert.equal(pauses.length, 4);
  });

  it("does not pause after a read that brought something", async () => {
    const { open } = server([fact("a"), fact("b")], 1, { $eve: "stream.ended" });
    assert.deepEqual((await read(open)).pauses, []);
  });

  it("pairs a call requested on one connection with its result on the next", async () => {
    const stored = [
      { at: "t", facts: [requested("a", "finalize_show", show)] },
      { at: "t", facts: [settled("a", { output: show })] },
    ];
    const { open } = server(stored, 1);
    const walker = new ShowStreamWalker();
    const kinds: string[] = [];
    for await (const events of followStream(open, 5, async () => {})) {
      kinds.push(...walker.stepLine(events).map((step) => step.kind));
    }
    assert.deepEqual(kinds, ["phase", "show"]);
  });
});

describe("how a build ends", () => {
  it("keeps going after a failed finalize, and takes the retry", () => {
    const { walker, steps } = walk([
      requested("a", "finalize_show", show),
      settled("a", { outcome: "failed", error: { message: "Duplicate track in show" } }),
      requested("b", "finalize_show", show),
      settled("b", { output: show }),
    ]);
    assert.equal(steps.at(-1)?.kind, "show");
    assert.equal(walker.lastFinalizeError, "Duplicate track in show");
  });

  it("reports the failed finalize when the turn ends without a show", () => {
    const { walker, steps } = walk([
      requested("a", "finalize_show", show),
      settled("a", { outcome: "failed", error: { message: "Duplicate track in show" } }),
      { type: "turn.settled", data: { outcome: "completed" } },
    ]);
    assert.deepEqual(steps.at(-1), { kind: "ended" });
    assert.equal(walker.toolCalls, 1);
    assert.equal(walker.lastFinalizeError, "Duplicate track in show");
  });

  it("takes the show from the call's input when eve leaves the output out", () => {
    const { steps } = walk([requested("a", "finalize_show", show), settled("a")]);
    const found = steps.at(-1);
    assert.ok(found && found.kind === "show");
    assert.deepEqual(found.show.slots.map((s) => s.position), [1, 2]);
  });

  it("says so when a completed finalize carries no show at all", () => {
    const { walker, steps } = walk([
      // eve sent references for both the input and the output.
      { type: "call.requested", data: { callId: "a", capability: { kind: "tool", name: "finalize_show" } } },
      settled("a"),
      { type: "turn.settled", data: { outcome: "completed" } },
    ]);
    assert.deepEqual(steps.at(-1), { kind: "ended" });
    assert.match(walker.lastFinalizeError ?? "", /not included/);
  });

  it("knows a turn that ended from a stream that just stopped", () => {
    assert.equal(walk([{ type: "turn.started" }]).walker.ended, false);
    assert.equal(walk([{ type: "turn.settled", data: { outcome: "completed" } }]).walker.ended, true);
  });

  it("reports a session that ended in failure, and one that is simply over", () => {
    assert.deepEqual(
      walk([{ type: "session.ended", data: { outcome: "failed", error: { message: "out of budget" } } }]).steps,
      [{ kind: "failed", detail: "out of budget" }],
    );
    assert.deepEqual(walk([{ type: "session.ended", data: { outcome: "completed" } }]).steps, [{ kind: "ended" }]);
  });

  it("takes a failed session's error for the turn it cancelled", () => {
    const walker = new ShowStreamWalker();
    const steps = walker.stepLine([
      { type: "turn.settled", data: { outcome: "cancelled" } },
      { type: "session.ended", data: { outcome: "failed", error: { message: "out of budget" } } },
    ]);
    assert.deepEqual(steps[0], { kind: "failed", detail: "out of budget" });
  });

  it("counts a call once even if its result is seen twice", () => {
    const { walker } = walk([requested("a", "search_tracks"), settled("a"), settled("a")]);
    assert.equal(walker.toolCalls, 1);
  });

  it("tells a show that is missing from one that is not valid", () => {
    const invalid = walk([requested("a", "finalize_show", { title: "" }), settled("a", { output: { title: "" } })]);
    assert.match(invalid.walker.lastFinalizeError ?? "", /not a valid show/);
  });

  it("reports a failed or cancelled turn with the agent's error", () => {
    for (const outcome of ["failed", "cancelled"]) {
      const { steps } = walk([
        { type: "turn.settled", data: { outcome, error: { code: "x", message: "model overloaded" } } },
      ]);
      assert.deepEqual(steps, [{ kind: "failed", detail: "model overloaded" }]);
    }
  });

  it("counts no tool calls when the agent only talks", () => {
    const { walker, steps } = walk([
      { type: "turn.started" },
      { type: "turn.settled", data: { outcome: "completed" } },
    ]);
    assert.deepEqual(steps.map((s) => s.kind), ["phase", "ended"]);
    assert.equal(walker.toolCalls, 0);
  });

  it("ignores a settled call it never saw requested, and unknown events", () => {
    const { walker, steps } = walk([settled("zz", { output: show }), { type: "something.new" }]);
    assert.deepEqual(steps, []);
    assert.equal(walker.toolCalls, 0);
  });
});
