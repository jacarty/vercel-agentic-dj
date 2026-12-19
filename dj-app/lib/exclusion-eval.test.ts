import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  excludedUrisFromSearchCalls,
  showUsesAnyUri,
} from "../lib/exclusion-eval.ts";
import type { Show } from "../lib/show-schema.ts";

describe("library exclusion helpers", () => {
  it("collects excluded URIs from search_tracks outputs", () => {
    const toolCalls = [
      {
        name: "search_tracks",
        output: {
          tracks: [
            { uri: "spotify:track:a", excluded: true },
            { uri: "spotify:track:b", excluded: false },
          ],
        },
      },
      {
        name: "search_tracks",
        output: {
          tracks: [{ uri: "spotify:track:c", excluded: true }],
        },
      },
    ];
    const uris = excludedUrisFromSearchCalls(toolCalls);
    assert.deepEqual([...uris].sort(), [
      "spotify:track:a",
      "spotify:track:c",
    ]);
  });

  it("detects when a show uses a forbidden URI", () => {
    const show: Show = {
      title: "t",
      theme: "t",
      persona: "p",
      notes: "Arc test fixture.",
      slots: [
        {
          position: 1,
          trackUri: "spotify:track:a",
          trackName: "A",
          artist: "X",
          intro: "i",
        },
      ],
    };
    assert.equal(showUsesAnyUri(show, new Set(["spotify:track:a"])), true);
    assert.equal(showUsesAnyUri(show, new Set(["spotify:track:b"])), false);
  });
});
