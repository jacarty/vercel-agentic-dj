"use client";

import { useState } from "react";
import type { Show } from "@/lib/show";

export default function ShowBuilder() {
  const [brief, setBrief] = useState("");
  const [show, setShow] = useState<Show | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  async function generate() {
    if (brief.trim() === "" || status === "loading") return;
    setStatus("loading");
    setError(null);
    setShow(null);
    try {
      const res = await fetch("/api/show", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ brief: brief.trim() }),
      });
      const data = (await res.json()) as { show?: Show; error?: string };
      if (!res.ok || !data.show) {
        throw new Error(data.error ?? `Request failed (${res.status}).`);
      }
      setShow(data.show);
      setStatus("idle");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("error");
    }
  }

  return (
    <section className="flex w-full max-w-xl flex-col gap-4">
      <div className="flex flex-col gap-2">
        <label htmlFor="brief" className="text-sm font-medium">
          Show brief
        </label>
        <textarea
          id="brief"
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder="e.g. Late-night drive through neon-lit Tokyo — moody synthwave, building energy"
          rows={3}
          className="resize-none rounded border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-neutral-500"
        />
        <button
          onClick={generate}
          disabled={status === "loading" || brief.trim() === ""}
          className="self-start rounded bg-green-600 px-5 py-2 font-medium text-white disabled:opacity-40"
        >
          {status === "loading" ? "Building show…" : "Generate show"}
        </button>
      </div>

      {status === "loading" && (
        <p className="text-sm text-neutral-500">
          The DJ is crate-digging — this can take up to a minute.
        </p>
      )}

      {error && <p className="text-sm text-red-600">{error}</p>}

      {show && <ShowView show={show} />}
    </section>
  );
}

function ShowView({ show }: { show: Show }) {
  return (
    <article className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold">{show.title}</h2>
        <p className="text-sm text-neutral-600">{show.theme}</p>
        <p className="text-xs italic text-neutral-500">{show.persona}</p>
      </header>

      <ol className="flex flex-col gap-3">
        {show.slots.map((slot) => (
          <li
            key={slot.trackUri}
            className="flex gap-3 rounded border border-neutral-200 p-3"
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
        ))}
      </ol>
    </article>
  );
}
