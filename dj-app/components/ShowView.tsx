import type { Show } from "@/lib/show";

type Props = {
  show: Show;
  activeUri: string | null;
};

// Pure presentation. Playback state lives in WebPlayer; this receives the
// current track URI to highlight the matching slot in the tracklist.
export default function ShowView({ show, activeUri }: Props) {
  return (
    <article className="flex w-full max-w-xl flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h2 className="font-heading text-xl font-semibold text-fg">{show.title}</h2>
        <p className="text-sm text-fg-secondary">{show.theme}</p>
        <p className="text-xs italic text-fg-muted">{show.persona}</p>
      </header>

      {show.notes && (
        <details className="rounded-card border border-border bg-card p-3">
          <summary className="cursor-pointer text-sm font-medium text-fg">
            DJ&apos;s notes
          </summary>
          <p className="mt-2 text-sm text-fg-secondary">{show.notes}</p>
        </details>
      )}

      <ol className="flex flex-col gap-3">
        {show.slots.map((slot) => {
          const isActive = slot.trackUri === activeUri;
          return (
            <li
              key={slot.trackUri}
              className={`flex gap-3 rounded-card border p-3 ${
                isActive
                  ? "border-mint bg-mint-soft"
                  : "border-border bg-card"
              }`}
            >
              <span className="text-sm tabular-nums text-fg-muted">
                {String(slot.position).padStart(2, "0")}
              </span>
              <div className="flex flex-col gap-1">
                <p className="text-sm font-medium text-fg">
                  {slot.trackName}
                  <span className="font-normal text-fg-muted">
                    {" "}
                    — {slot.artist}
                  </span>
                </p>
                <p className="text-sm text-fg-secondary">{slot.intro}</p>
              </div>
            </li>
          );
        })}
      </ol>
    </article>
  );
}
