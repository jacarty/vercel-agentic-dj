"use client";

import { useEffect, useState } from "react";

// Sun in light, moon in dark — the icon swap is CSS-driven off [data-theme], so
// this only needs to flip the attribute and remember the choice. The no-flash
// script in layout.tsx sets the initial value before paint.
export default function ThemeToggle() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  useEffect(() => {
    const current = document.documentElement.getAttribute("data-theme");
    if (current === "light" || current === "dark") setTheme(current);
  }, []);

  function toggle() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("theme", next);
    } catch {
      // Storage unavailable — the toggle still works for this session.
    }
  }

  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={toggle}
      aria-label="Toggle dark mode"
    >
      <span className="icon-sun" aria-hidden>
        ☼
      </span>
      <span className="icon-moon" aria-hidden>
        ☾
      </span>
    </button>
  );
}
