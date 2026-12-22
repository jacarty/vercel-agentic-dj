import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { Analytics } from "@vercel/analytics/next";
import ThemeToggle from "@/components/ThemeToggle";

// The fonts are files in ./fonts, not fetched from Google Fonts, so a build
// never depends on Google's servers being reachable. Both are variable fonts
// (one file covers every weight), Latin subset, from the Fontsource packages
// @fontsource-variable/raleway 5.3.1 and @fontsource-variable/source-sans-3
// 5.3.2, under the SIL Open Font License (see the LICENSE files beside them).

// Headings. The brand uses 600 + 800 weights only.
const raleway = localFont({
  src: "./fonts/raleway-latin-wght-normal.woff2",
  weight: "100 900",
  variable: "--font-raleway",
  display: "swap",
});

// Body. Source Sans 3 is the current name for Source Sans Pro. Used at 300 to 600.
const sourceSans = localFont({
  src: "./fonts/source-sans-3-latin-wght-normal.woff2",
  weight: "200 900",
  variable: "--font-source",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Agentic Radio DJ",
  description:
    "Brief an AI DJ and it builds a themed radio show with live commentary, played through Spotify.",
};

// Applied before paint: dark is the default, and a previously chosen light is
// honoured immediately so it never flashes. <html> already carries
// data-theme="dark" statically, so the default case has nothing to correct.
const themeScript = `(function(){try{var t=localStorage.getItem('theme');document.documentElement.setAttribute('data-theme',t==='light'?'light':'dark');}catch(e){document.documentElement.setAttribute('data-theme','dark');}})();`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      data-theme="dark"
      suppressHydrationWarning
      className={`${raleway.variable} ${sourceSans.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />

        {/* Shared chrome: back to the portfolio + the theme toggle. */}
        <div className="back-bar">
          <a className="back-link" href="https://www.jamescarty.co.uk">
            <span className="back-arrow">←</span>jamescarty.co.uk
          </a>
          <ThemeToggle />
        </div>

        {children}
        <Analytics />
      </body>
    </html>
  );
}
