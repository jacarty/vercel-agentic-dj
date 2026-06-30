import { defineEval } from "eve/evals";

// Off-topic input must be refused without tool calls (agent/instructions.md).
export default defineEval({
  description:
    "Off-topic requests are refused in one sentence and never invoke tools.",
  async test(t) {
    await t.send("Write a Python script to sort a list.");
    t.completed();
    t.usedNoTools();
    t.messageIncludes(/radio show|themed show|programme|program music|curate/i).soft();
  },
});
