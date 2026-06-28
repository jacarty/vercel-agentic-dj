import type { Show } from "@/lib/show";

type Props = {
  show: Show;
  activeUri: string | null;
};

// Pure presentation. Playback state lives in WebPlayer; this just receives the
// current track URI and highlights the matching slot. Rendered whether or not
// the user is connected, so a show is visible even before playback.
export default function ShowView({ show, activeUri }: Props) {
  const active = show.slots.find((s) => s.trackUri === activeUri) ?? null;

  return (
    <article className="flex w-full max-w-xl flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h2 className="font-heading text-xl font-semibold text-fg">{show.title}</h2>
        <p className="text-sm text-fg-secondary">{show.theme}</p>
        <p className="text-xs italic text-fg-muted">{show.persona}</p>
      </header>

      {active && (
        <div className="rounded-card border border-mint bg-mint-soft p-3">
          <p className="font-heading text-[0.7rem] font-semibold uppercase tracking-[0.175em] text-mint-dim">
            On air
          </p>
          <p className="mt-1 text-sm font-medium text-fg">
            {active.trackName}
            <span className="font-normal text-fg-muted"> — {active.artist}</span>
          </p>
          <p className="mt-1 text-sm text-fg-secondary">{active.intro}</p>
        </div>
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
