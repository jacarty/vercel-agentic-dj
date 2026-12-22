"use client";

// Sun in light, moon in dark — the icon swap is CSS-driven off [data-theme], so
// this only needs to flip the attribute and remember the choice. The no-flash
// script in layout.tsx sets the initial value before paint.
export default function ThemeToggle() {
  function toggle() {
    // The attribute is the source of truth; nothing here renders from it.
    const current = document.documentElement.getAttribute("data-theme");
    const next = current === "light" ? "dark" : "light";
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
