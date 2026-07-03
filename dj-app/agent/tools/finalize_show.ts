import { defineTool } from "eve/tools";
import { showSchema, type Show } from "../../lib/show-schema";

export type { Show };

export default defineTool({
  description:
    "Validate and emit the finished show. Call once, last, with the complete ordered tracklist and its DJ intros.",
  inputSchema: showSchema,
  outputSchema: showSchema,
  async execute(show) {
    // Reject the same track appearing twice.
    const seen = new Set<string>();
    for (const slot of show.slots) {
      if (seen.has(slot.trackUri)) {
        throw new Error(`Duplicate track in show: ${slot.trackUri}`);
      }
      seen.add(slot.trackUri);
    }

    // Normalise positions to a clean 1..n in array order.
    const slots = show.slots.map((slot, i) => ({ ...slot, position: i + 1 }));
    const finalShow = { ...show, slots };

    // Dev-only: append the validated show to a local JSONL log so we can
    // eyeball intros, cues, and resolved URIs across runs. One JSON object per
    // line ({ at, show }), gitignored. Best-effort; never fails the tool.
    // Skipped in production (read-only FS on Vercel anyway).
    if (process.env.NODE_ENV !== "production") {
      try {
        const { appendFile } = await import("node:fs/promises");
        const entry = JSON.stringify({
          at: new Date().toISOString(),
          show: finalShow,
        });
        await appendFile("shows.jsonl", entry + "\n");
      } catch {
        // best-effort only
      }
    }

    return finalShow;
  },
  // The model built this; it only needs a confirmation back, not the whole object.
  toModelOutput(show) {
    return {
      type: "text",
      value: `Show finalised: "${show.title}" — ${show.slots.length} tracks, notes captured.`,
    };
  },
});
