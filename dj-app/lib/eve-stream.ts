// Reads an eve session stream (stream version 27) and picks out what a show
// build needs: progress phases, the finished show, and how the turn ended.
// Pure and free of I/O, so a recorded stream can be replayed through it in tests.
//
// The stream is newline-delimited JSON. A line is one of:
//   { at, facts: [event, ...] }   the events one state change produced
//   { progress: event }           streamed text or tool input; ignored here
//   { $eve: "heartbeat" }         keep-alive; ignored here
//   { $eve: "stream.lease-ended" } this read is over; reconnect from the cursor
//   { $eve: "stream.ended" }      the session has ended; nothing more will come
//   { $eve: "progress", progress } live output that is not a stored line
//   { $eve: "position", next }    the next stored line is number `next`
//
// eve ends every read after about a minute, whatever the session is doing, so
// a build that takes longer is read over several connections. The cursor is
// the number of the next stored line. Fact lines and plain progress lines are
// stored and move it on by one; a line with `$eve` is eve's own transport and
// does not, except a position record, which sets it. It is passed as
// `startIndex` on the next connection.
//
// A tool call is two events. `call.requested` names the tool and carries its
// input; `call.settled` carries only the call's id, outcome and output. So the
// walker remembers each requested call to know what a settled one was.

import { showSchema, type Show } from "./show-schema.ts";

export type EveEvent = {
  type: string;
  data?: {
    callId?: string;
    capability?: { kind?: string; name?: string };
    input?: unknown;
    outcome?: string;
    output?: unknown;
    error?: { code?: string; message?: string };
  };
};

export type WalkStep =
  | { kind: "phase"; phase: string }
  | { kind: "show"; show: Show }
  // The turn failed or was cancelled. `detail` is the agent's own error text.
  | { kind: "failed"; detail: string | null }
  // The turn, or the session, ended and no show was finalised.
  | { kind: "ended" };

export type LineKind =
  | { kind: "stored" }
  | { kind: "lease-ended" }
  | { kind: "ended" }
  | { kind: "position"; next: number }
  | { kind: "other" };

/** What a parsed stream line means for the reader's cursor and its connection. */
export function lineKind(line: unknown): LineKind {
  if (!line || typeof line !== "object") return { kind: "other" };
  const record = line as Record<string, unknown>;
  // Anything eve marks as its own is transport, whatever else it carries.
  if (typeof record.$eve === "string") {
    if (record.$eve === "stream.lease-ended") return { kind: "lease-ended" };
    if (record.$eve === "stream.ended") return { kind: "ended" };
    if (record.$eve === "position" && Number.isSafeInteger(record.next)) {
      return { kind: "position", next: record.next as number };
    }
    return { kind: "other" };
  }
  if ("facts" in record || "progress" in record) return { kind: "stored" };
  return { kind: "other" };
}

/**
 * The events of a session, a stored line's worth at a time and in order, read
 * over as many connections as it takes. `open(startIndex)` connects and yields the parsed lines from that
 * cursor on. It ends when eve says the session has ended, when a read ends
 * without eve asking for another (a dropped stream), or after `maxReads`
 * connections.
 */
export async function* followStream(
  open: (startIndex: number) => Promise<AsyncIterable<unknown>>,
  maxReads: number,
  pause: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): AsyncGenerator<EveEvent[]> {
  let cursor = 0;
  for (let reads = 0; reads < maxReads; reads++) {
    const before = cursor;
    let renew = false;
    for await (const line of await open(cursor)) {
      const what = lineKind(line);
      if (what.kind === "ended") return;
      if (what.kind === "lease-ended") renew = true;
      if (what.kind === "stored") cursor++;
      if (what.kind === "position") cursor = what.next;
      const events = eventsOfLine(line);
      if (events.length > 0) yield events;
    }
    if (!renew) return;
    // A read that brought nothing new: do not come straight back.
    if (cursor === before) await pause(EMPTY_READ_PAUSE_MS);
  }
}

const EMPTY_READ_PAUSE_MS = 500;

/** The events on one parsed stream line. Progress and heartbeat lines have none. */
export function eventsOfLine(line: unknown): EveEvent[] {
  if (!line || typeof line !== "object") return [];
  const facts = (line as { facts?: unknown }).facts;
  if (!Array.isArray(facts)) return [];
  return facts.filter(
    (fact): fact is EveEvent =>
      !!fact && typeof fact === "object" && typeof fact.type === "string",
  );
}

const FINALIZE = "finalize_show";
const SEARCH = "search_tracks";

/** Walks the events of one show build, in order. */
export class ShowStreamWalker {
  /** Settled calls to the tools and skills a real build uses. Zero means the agent did nothing. */
  toolCalls = 0;
  /** Why the latest finalize_show attempt did not produce a show, if one failed. */
  lastFinalizeError: string | null = null;
  /** The turn, or the session, was seen to end. False when the stream just stopped. */
  ended = false;

  private readonly calls = new Map<
    string,
    { kind: string; name: string; input: unknown }
  >();

  /**
   * The steps one stored line produces. A session that fails cancels its turn
   * and carries the error itself, so a failure with no detail takes the detail
   * of another failure on the same line.
   */
  stepLine(events: EveEvent[]): WalkStep[] {
    const steps = events.flatMap((event) => this.step(event) ?? []);
    const explained = steps.find((s) => s.kind === "failed" && s.detail);
    return explained
      ? steps.map((s) => (s.kind === "failed" && !s.detail ? explained : s))
      : steps;
  }

  step(event: EveEvent): WalkStep | null {
    const data = event.data ?? {};
    switch (event.type) {
      case "turn.started":
        return { kind: "phase", phase: "Briefing the DJ…" };

      case "call.requested": {
        const name = data.capability?.name;
        if (!data.callId || !name) return null;
        this.calls.set(data.callId, {
          kind: data.capability?.kind ?? "",
          name,
          input: data.input,
        });
        // The DJ writes the intros while assembling the finalize_show call, a
        // long stretch with no tool result. Once it is requested the
        // composition is done, so this is the closing phase.
        return name === FINALIZE
          ? { kind: "phase", phase: "Finalising the show…" }
          : null;
      }

      case "call.settled": {
        const call = data.callId ? this.calls.get(data.callId) : undefined;
        if (!call || !data.callId) return null;
        // Settled once: a repeat of the same line must not count twice.
        this.calls.delete(data.callId);
        const completed = data.outcome === "completed";

        if (call.kind === "skill") {
          this.toolCalls++;
          return { kind: "phase", phase: "Consulting the playbook…" };
        }
        if (call.name === SEARCH) {
          this.toolCalls++;
          return { kind: "phase", phase: "Crate-digging…" };
        }
        if (call.name !== FINALIZE) return null;

        this.toolCalls++;
        if (!completed) {
          // Not the end: eve hands the tool error back to the model, which can
          // pick again and call finalize_show once more.
          this.lastFinalizeError = errorText(event) ?? this.lastFinalizeError;
          return null;
        }
        // eve can leave a large output out of the stream and send a reference
        // instead. The tool only validates and renumbers what it was given, so
        // the requested input is the same show.
        const show = asShow(data.output) ?? asShow(call.input);
        if (show) return { kind: "show", show };
        this.lastFinalizeError =
          data.output === undefined && call.input === undefined
            ? "the finished show was not included in the agent's stream"
            : "the finished show in the agent's stream was not a valid show";
        return null;
      }

      // A session ends "completed" when it is simply over; anything else is a
      // failure, and carries the error for a turn it cancelled on the way.
      case "turn.settled":
      case "session.ended":
        this.ended = true;
        return data.outcome === "completed"
          ? { kind: "ended" }
          : { kind: "failed", detail: errorText(event) ?? this.lastFinalizeError };

      // Keep a default: eve adds event types without changing the stream version.
      default:
        return null;
    }
  }
}

function asShow(value: unknown): Show | null {
  const parsed = showSchema.safeParse(value);
  if (!parsed.success) return null;
  // As finalize_show does: positions are a clean 1..n in array order.
  const slots = parsed.data.slots.map((slot, i) => ({ ...slot, position: i + 1 }));
  return { ...parsed.data, slots };
}

function errorText(event: EveEvent): string | null {
  const error = event.data?.error;
  for (const text of [error?.message, error?.code]) {
    if (typeof text === "string" && text.trim() !== "") return text;
  }
  return null;
}
