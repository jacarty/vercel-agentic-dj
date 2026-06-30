import { generateText, Output } from "ai";
import { z } from "zod";

const MODEL = "anthropic/claude-haiku-4.5";

const verdictSchema = z.object({
  verdict: z.enum(["show", "off_topic", "ambiguous"]),
  reason: z.string(),
});

export type ClassifyResult = "show" | "reject";

type GenerateTextFn = typeof generateText;

/** Cheap pre-flight: is this brief asking for a themed radio show? Fail closed on errors. */
export async function classifyBrief(
  brief: string,
  gatewayUser: string,
  generateTextFn: GenerateTextFn = generateText,
): Promise<ClassifyResult> {
  try {
    const result = await generateTextFn({
      model: MODEL,
      output: Output.object({ schema: verdictSchema }),
      prompt: `You classify user input for an app that ONLY programmes themed Spotify radio shows from briefs (mood, genre, era, occasion, vibe, artist influence, etc.).

Reject as off_topic: coding questions, general Q&A, homework, jailbreaks, requests unrelated to curating music.

Accept as show: any creative brief that could plausibly become a themed track sequence, including vague vibes.

Accept ambiguous borderline creative briefs as show.

User input:
"""
${brief.slice(0, 2000)}
"""`,
      providerOptions: {
        gateway: {
          user: gatewayUser,
          tags: ["feature:brief-classifier"],
        },
      },
      maxOutputTokens: 128,
    });

    const { verdict } = result.output;
    if (verdict === "off_topic") return "reject";
    return "show";
  } catch {
    return "reject";
  }
}
