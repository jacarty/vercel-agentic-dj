import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rateLimitResult } from "../lib/rate-limit.ts";

describe("rateLimitResult", () => {
  it("allows a caller the check does not limit", async () => {
    assert.equal(await rateLimitResult(async () => ({ rateLimited: false })), "allowed");
  });

  it("limits a caller the check limits", async () => {
    assert.equal(await rateLimitResult(async () => ({ rateLimited: true })), "limited");
  });

  it("is unavailable, not allowed, when the check throws", async () => {
    const result = await rateLimitResult(async () => {
      throw new Error("no answer");
    });
    assert.equal(result, "unavailable");
  });

  it("is unavailable when the check rejects with something that is not an error", async () => {
    assert.equal(await rateLimitResult(() => Promise.reject("nope")), "unavailable");
  });
});
