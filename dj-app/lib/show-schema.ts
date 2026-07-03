import { z } from "zod";

// Shared Zod contract for the show artifact. Imported by the agent's
// finalize_show tool and eval helpers — keep in sync with lib/show.ts types
// consumed by the player (types-only mirror, no import across that boundary).

export const slotSchema = z.object({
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

export const showSchema = z.object({
  title: z.string().min(1),
  theme: z.string().min(1),
  persona: z.string().min(1),
  notes: z.string().min(1).max(800),
  slots: z.array(slotSchema).min(1),
});

export type Show = z.infer<typeof showSchema>;
