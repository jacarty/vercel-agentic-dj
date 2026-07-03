// The Show contract emitted by the agent's finalize_show tool.
//
// The player is a separate app with its own dependency tree, so this mirrors
// the agent-side Zod schema rather than importing across the boundary. Keep it
// in sync with lib/show-schema.ts and agent/tools/finalize_show.ts.

export type Slot = {
  position: number;
  trackUri: string; // spotify:track:...
  trackName: string;
  artist: string;
  intro: string;
};

export type Show = {
  title: string;
  theme: string;
  persona: string;
  notes: string;
  slots: Slot[];
};
