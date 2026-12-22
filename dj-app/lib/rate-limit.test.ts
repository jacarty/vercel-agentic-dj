import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { rateLimitResult } from "../lib/rate-limit.ts";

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
