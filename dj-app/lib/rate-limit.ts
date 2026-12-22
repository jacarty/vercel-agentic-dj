// What a rate-limit check decided. "unavailable" means there is no usable
// answer: the check failed, its rule is not configured, or its reply was not
// one this code knows. The caller refuses, as it would a limit.
export type RateLimitResult = "allowed" | "limited" | "unavailable";

type CheckReply = { rateLimited?: unknown; error?: unknown } | null | undefined;

export async function rateLimitResult(
  check: () => Promise<CheckReply>,
): Promise<RateLimitResult> {
  try {
    const reply = await check();
    if (reply?.error === "not-found") {
      console.error("rate limit check: rule not configured");
      return "unavailable";
    }
    if (reply?.rateLimited === true) return "limited";
    if (reply?.rateLimited === false) return "allowed";
    console.error("rate limit check: no usable answer");
    return "unavailable";
  } catch (error) {
    console.error(
      "rate limit check failed:",
      error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : typeof error,
    );
    return "unavailable";
  }
}

// Guests and signed-in users share one rule. The prefix keeps their counts
// apart, so an IP can never be counted as a user id or the other way round.
export function buildRateLimitKey(kind: "guest" | "user", id: string): string {
  return `${kind}:${id}`;
}
