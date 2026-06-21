import type { Show } from "@/lib/show";

// Runs server-side, so it reaches the agent on loopback with no CORS and
// without exposing the agent URL to the browser. The agent's eve channel
// accepts loopback callers under localDev() auth, so no credentials are
// needed in development. Node runtime: we read the response body as a stream.
export const runtime = "nodejs";

const AGENT_URL = process.env.AGENT_URL ?? "http://127.0.0.1:2000";

// A show is several model steps plus a Spotify search per track, so give the
// agent room. This budget covers the POST and the whole stream read.
const TIMEOUT_MS = 120_000;

export async function POST(req: Request) {
  let brief: string;
  try {
    const body = (await req.json()) as { brief?: unknown };
    if (typeof body.brief !== "string" || body.brief.trim() === "") {
      return Response.json(
        { error: "Provide a non-empty 'brief'." },
        { status: 400 },
      );
    }
    brief = body.brief.trim();
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const show = await generateShow(brief, controller.signal);
    return Response.json({ show });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A timed-out run aborts; report that distinctly from an upstream error.
    const status = controller.signal.aborted ? 504 : 502;
    return Response.json({ error: message }, { status });
  } finally {
    clearTimeout(timeout);
  }
}

async function generateShow(brief: string, signal: AbortSignal): Promise<Show> {
  // 1. Start a durable session with the brief as the user message.
  const startRes = await fetch(`${AGENT_URL}/eve/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: brief }),
    signal,
  });
  if (!startRes.ok) {
    throw new Error(
      `Agent session start failed: ${startRes.status} ${await startRes.text()}`,
    );
  }
  const { sessionId } = (await startRes.json()) as { sessionId?: string };
  if (!sessionId) throw new Error("Agent did not return a sessionId.");

  // 2. Attach to that session's NDJSON event stream.
  const streamRes = await fetch(
    `${AGENT_URL}/eve/v1/session/${sessionId}/stream`,
    { headers: { accept: "application/x-ndjson" }, signal },
  );
  if (!streamRes.ok || !streamRes.body) {
    throw new Error(
      `Agent stream failed: ${streamRes.status} ${await streamRes.text()}`,
    );
  }

  // 3. Walk the stream until finalize_show's result lands, or the turn ends
  //    without one. finalize_show is the agent's last action, so its
  //    action.result always precedes turn.completed.
  for await (const event of readNdjson(streamRes.body)) {
    const show = showFromEvent(event);
    if (show) return show;

    if (event.type === "turn.failed" || event.type === "session.failed") {
      const msg = event.data?.message ?? "the agent reported a failure.";
      throw new Error(`Agent failed before emitting a show: ${msg}`);
    }
    if (
      event.type === "turn.completed" ||
      event.type === "session.waiting" ||
      event.type === "session.completed"
    ) {
      throw new Error("The agent finished the turn without finalising a show.");
    }
  }

  throw new Error("Stream ended before the agent finalised a show.");
}

// Pull the Show off a finalize_show tool result; null for any other event.
// finalize_show slims the *model's* view via toModelOutput, but the full
// validated object still rides on action.result for channels/consumers.
function showFromEvent(event: EveEvent): Show | null {
  if (event.type !== "action.result") return null;

  const result = event.data?.result;
  if (
    !result ||
    result.kind !== "tool-result" ||
    result.toolName !== "finalize_show"
  ) {
    return null;
  }

  if (event.data?.status !== "completed") {
    throw new Error(
      `finalize_show did not complete (status: ${event.data?.status}).`,
    );
  }

  // The tool's outputSchema already validated this on the agent side.
  return result.output as Show;
}

// Minimal NDJSON reader: decode the byte stream, split on newlines, and yield
// one parsed JSON object per complete line. Partial lines are buffered across
// chunk boundaries; a trailing unterminated line is flushed at the end.
async function* readNdjson(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<EveEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield JSON.parse(line) as EveEvent;
      }
    }
    const tail = buffer.trim();
    if (tail) yield JSON.parse(tail) as EveEvent;
  } finally {
    reader.releaseLock();
  }
}

// Just the slice of eve's event shape this route reads. The full discriminated
// union lives in eve/client (HandleMessageStreamEvent); we deliberately don't
// import it, to keep eve out of the player's dependency tree.
type EveEvent = {
  type: string;
  data?: {
    status?: string;
    message?: string;
    result?: {
      kind?: string;
      toolName?: string;
      output?: unknown;
    };
  };
};
