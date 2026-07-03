import type { Show } from "@/lib/show";

const LAST_SHOW_KEY = "dj:lastShow";

export function persistShow(show: Show): void {
  try {
    localStorage.setItem(LAST_SHOW_KEY, JSON.stringify(show));
  } catch {
    // localStorage unavailable (private mode quirks) — in-memory state still works.
  }
}

export function loadPersistedShow(): Show | null {
  try {
    const raw = localStorage.getItem(LAST_SHOW_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isShow(parsed)) {
      clearPersistedShow();
      return null;
    }
    return parsed;
  } catch {
    clearPersistedShow();
    return null;
  }
}

export function clearPersistedShow(): void {
  try {
    localStorage.removeItem(LAST_SHOW_KEY);
  } catch {
    // ignore
  }
}

function isShow(value: unknown): value is Show {
  if (!value || typeof value !== "object") return false;
  const show = value as Record<string, unknown>;
  if (typeof show.title !== "string") return false;
  if (show.notes !== undefined && typeof show.notes !== "string") return false;
  if (!Array.isArray(show.slots) || show.slots.length === 0) return false;
  return show.slots.every(isSlot);
}

function isSlot(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const slot = value as Record<string, unknown>;
  return (
    typeof slot.trackUri === "string" &&
    typeof slot.trackName === "string" &&
    typeof slot.artist === "string"
  );
}
