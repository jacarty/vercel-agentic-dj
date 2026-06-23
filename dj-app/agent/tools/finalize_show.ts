import { defineTool } from "eve/tools";
import { z } from "zod";

const slotSchema = z.object({
  position: z.number().int().min(1),
  trackUri: z
    .string()
    .regex(
      /^spotify:track:[A-Za-z0-9]+$/,
      "must be a spotify:track: URI returned by search_tracks",
    ),
  trackName: z.string().min(1),
  artist: z.string().min(1),
  intro: z.string().min(1),
});

// The seam between the agent and the player. The player consumes exactly this.
const showSchema = z.object({
  title: z.string().min(1),
  theme: z.string().min(1),
  persona: z.string().min(1),
  slots: z.array(slotSchema).min(1),
});

export type Show = z.infer<typeof showSchema>;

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
      value: `Show finalised: "${show.title}" — ${show.slots.length} tracks.`,
    };
  },
});
