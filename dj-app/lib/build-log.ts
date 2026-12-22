export type BuildLogEvent =
  | "build_rejected"
  | "build_failed"
  | "build_succeeded";

export type BuildLogOutcome =
  | "classifier_off_topic"
  | "classifier_error"
  | "no_finalize"
  | "no_tools"
  | "rate_limit"
  | "rate_limit_unavailable"
  | "auth_required"
  | "stream_error"
  | "success";

export type BuildLogPayload = {
  event: BuildLogEvent;
  outcome: BuildLogOutcome;
  actor: "guest" | "spotify";
  userId?: string;
  briefPreview?: string;
  sessionId?: string;
  toolCalls?: number;
};

function preview(brief: string | undefined): string | undefined {
  if (!brief) return undefined;
  const trimmed = brief.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= 120 ? trimmed : trimmed.slice(0, 120) + "…";
}

export function logBuildEvent(payload: BuildLogPayload & { brief?: string }): void {
  const { brief, ...rest } = payload;
  const line = {
    at: new Date().toISOString(),
    ...rest,
    briefPreview: rest.briefPreview ?? preview(brief),
  };
  console.log(JSON.stringify(line));

  if (
    process.env.NODE_ENV !== "production" &&
    (line.event === "build_rejected" || line.event === "build_failed")
  ) {
    void appendRejected(line);
  }
}

async function appendRejected(line: Record<string, unknown>): Promise<void> {
  try {
    const { appendFile } = await import("node:fs/promises");
    await appendFile("rejected.jsonl", JSON.stringify(line) + "\n");
  } catch {
    // best-effort only
  }
}
