import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatExcludeKnownBrief } from "./exclude-known-brief.ts";

describe("formatExcludeKnownBrief", () => {
  it("requires anchor searches and names artists", () => {
    const message = formatExcludeKnownBrief(
      {
        artists: ["Khruangbin", "Tycho", "Bonobo"],
        anchors: [
          {
            uri: "spotify:track:a",
            name: "Time (You and I)",
            artist: "Khruangbin",
          },
          { uri: "spotify:track:b", name: "Awake", artist: "Tycho" },
        ],
      },
      7,
    );

    assert.match(message, /Khruangbin, Tycho, Bonobo/);
    assert.match(message, /call search_tracks for each reference track/);
    assert.match(message, /- Time \(You and I\) by Khruangbin/);
    assert.match(message, /- Awake by Tycho/);
    assert.match(message, /Programme exactly 7 tracks/);
  });
});
