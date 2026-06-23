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
        <h2 className="text-xl font-semibold">{show.title}</h2>
        <p className="text-sm text-neutral-600">{show.theme}</p>
        <p className="text-xs italic text-neutral-500">{show.persona}</p>
      </header>

      {active && (
        <div className="rounded border border-green-600 bg-green-50 p-3">
          <p className="text-xs font-medium uppercase tracking-wide text-green-700">
            On air
          </p>
          <p className="mt-1 text-sm font-medium">
            {active.trackName}
            <span className="font-normal text-neutral-500">
              {" "}
              — {active.artist}
            </span>
          </p>
          <p className="mt-1 text-sm text-neutral-700">{active.intro}</p>
        </div>
      )}

      <ol className="flex flex-col gap-3">
        {show.slots.map((slot) => {
          const isActive = slot.trackUri === activeUri;
          return (
            <li
              key={slot.trackUri}
              className={`flex gap-3 rounded border p-3 ${
                isActive ? "border-green-600 bg-green-50" : "border-neutral-200"
              }`}
            >
              <span className="text-sm tabular-nums text-neutral-400">
                {String(slot.position).padStart(2, "0")}
              </span>
              <div className="flex flex-col gap-1">
                <p className="text-sm font-medium">
                  {slot.trackName}
                  <span className="font-normal text-neutral-500">
                    {" "}
                    — {slot.artist}
                  </span>
                </p>
                <p className="text-sm text-neutral-600">{slot.intro}</p>
              </div>
            </li>
          );
        })}
      </ol>
    </article>
  );
}
