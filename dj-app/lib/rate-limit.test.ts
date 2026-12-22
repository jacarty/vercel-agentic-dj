import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { buildRateLimitKey, rateLimitResult } from "../lib/rate-limit.ts";

describe("rateLimitResult", () => {
  beforeEach(() => {
    mock.method(console, "error", () => {});
  });

  it("allows a caller the check does not limit", async () => {
    assert.equal(await rateLimitResult(async () => ({ rateLimited: false })), "allowed");
  });

  it("limits a caller the check limits", async () => {
    assert.equal(await rateLimitResult(async () => ({ rateLimited: true })), "limited");
    assert.equal(await rateLimitResult(async () => ({ rateLimited: true, error: "blocked" })), "limited");
  });

  it("is unavailable when the check throws", async () => {
    const result = await rateLimitResult(async () => {
      throw new Error("no answer");
    });
    assert.equal(result, "unavailable");
    assert.equal(await rateLimitResult(() => Promise.reject("nope")), "unavailable");
    assert.equal(
      await rateLimitResult(() => {
        throw new Error("at once");
      }),
      "unavailable",
    );
  });

  it("is unavailable when the rule is not configured", async () => {
    assert.equal(
      await rateLimitResult(async () => ({ rateLimited: false, error: "not-found" })),
      "unavailable",
    );
  });

  it("is unavailable when the reply is not a yes or a no", async () => {
    for (const reply of [{}, { rateLimited: undefined }, { rateLimited: "false" }, null, undefined]) {
      assert.equal(await rateLimitResult(async () => reply), "unavailable");
    }
  });
});

describe("buildRateLimitKey", () => {
  it("keeps a guest and a user with the same id on separate counts", () => {
    assert.equal(buildRateLimitKey("guest", "203.0.113.7"), "guest:203.0.113.7");
    assert.equal(buildRateLimitKey("user", "abc123"), "user:abc123");
    assert.notEqual(buildRateLimitKey("guest", "abc123"), buildRateLimitKey("user", "abc123"));
  });
});
