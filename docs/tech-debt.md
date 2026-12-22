# Tech Debt

<!--
Known gaps and drift, kept honest. Add a row when a gate finding is deferred
("Known gaps" in a PR body), when a shortcut lands on purpose, or when the
codebase-review agent finds drift at a phase boundary (docs/process.md).
Delete the row in the PR that fixes it; git history keeps the record.
-->

| Item | Area | Impact | Found | Fix plan |
|---|---|---|---|---|
| CI runs lint and unit tests but no type check | `.github/workflows/ci.yml` | Medium | Toolkit adoption, 2026-12-22 | Add `npx tsc --noEmit` once the Eve upgrade has `main` building again |
| Ten effects set state directly, which the `react-hooks/set-state-in-effect` lint rule flags; the rule is turned down to a warning | `dj-app/components/ShowBuilder.tsx` (4), `dj-app/app/page.tsx` (2), `WebPlayer.tsx`, `ThemeToggle.tsx`, `LikeTrackButton.tsx`, `app/callback/page.tsx`; `dj-app/eslint.config.mjs` | Medium | Toolkit adoption, 2026-12-22 | Rework each effect and test it in the running app after the Eve upgrade, then set the rule back to an error |
| The app cannot be deployed: Vercel blocks Eve below 0.18.0, and the repo is on 0.11.10 | `dj-app/package.json` | High | Toolkit adoption, 2026-12-22 | Upgrade Eve in its own pull request |
