import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { generateText } from "ai";
import { classifyBrief } from "./brief-classifier.ts";

type Verdict = "show" | "off_topic" | "ambiguous";

function mockGenerate(verdict: Verdict) {
  const fn = (async () => ({
    output: { verdict, reason: "fixture" },
  })) as unknown as typeof generateText;
  return fn;
}

describe("classifyBrief", () => {
  it("accepts a clear show brief", async () => {
    const result = await classifyBrief(
      "Late-night deep house for a warehouse set",
      "guest:test",
      mockGenerate("show"),
    );
    assert.equal(result, "show");
  });

  it("accepts ambiguous creative briefs as show", async () => {
    const result = await classifyBrief(
      "Something for a rainy evening",
      "guest:test",
      mockGenerate("ambiguous"),
    );
    assert.equal(result, "show");
  });

  it("rejects off-topic input", async () => {
    const result = await classifyBrief(
      "Write a Python script to sort a list",
      "guest:test",
      mockGenerate("off_topic"),
    );
    assert.equal(result, "reject");
  });

  it("fail-closed when the model call throws", async () => {
    const failing = (async () => {
      throw new Error("gateway down");
    }) as unknown as typeof generateText;
    const result = await classifyBrief("Jazz for dinner", "guest:test", failing);
    assert.equal(result, "reject");
  });

  it("truncates briefs longer than 2000 characters", async () => {
    let capturedPrompt = "";
    const spy = (async (opts: { prompt?: string }) => {
      capturedPrompt = opts.prompt ?? "";
      return { output: { verdict: "show" as const, reason: "ok" } };
    }) as unknown as typeof generateText;

    await classifyBrief("x".repeat(3000), "guest:test", spy);
    assert.ok(capturedPrompt.includes("x".repeat(2000)));
    assert.ok(!capturedPrompt.includes("x".repeat(2001)));
  });
});
