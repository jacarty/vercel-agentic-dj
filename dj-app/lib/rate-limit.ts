// What a rate-limit check decided. "unavailable" means the check itself
// failed, so there is no answer: the caller refuses, as it would a limit.
export type RateLimitResult = "allowed" | "limited" | "unavailable";

export async function rateLimitResult(
  check: () => Promise<{ rateLimited: boolean }>,
): Promise<RateLimitResult> {
  try {
    const { rateLimited } = await check();
    return rateLimited ? "limited" : "allowed";
  } catch (error) {
    console.error(
      "rate limit check failed:",
      error instanceof Error ? error.message : String(error),
    );
    return "unavailable";
  }
}
