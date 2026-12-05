# Hub web app

The new hub (`src/next/`, served at `/next`) follows `DESIGN.md` next to this file: read it before changing anything
there. Screens compose `src/next/ds` only; the rules below are the classic hub's (`src/screens`, `src/ui`).

Before using ui-sdk, follow the ui-sdk skill (`.claude/skills/ui-sdk/` at the repo root) and read
`node_modules/@ui-sdk/react/docs/llms.txt`. To build a new component, also search
`node_modules/@ui-sdk/react/docs/core.md` by heading, and read `rendering.md` next to it.

- Screens use UI SDK only through the wrappers in `src/ui/` (a lint rule enforces it). Check each wrapper's parts
  against its component page in `docs/components/`.
- The agent bridge starts in `src/ui/agent.ts`; `src/ui/agent.test.tsx` is the agent test.
- One primitive per visual concept, in `src/ui/`; screens compose them and never restyle a copy:
  banners `Callout` (page.tsx), page heads `PageHead` / `Hero` (with `eyebrow`) / `Section` (with `lead`), number
  strips and hairline grids `Tiles` + `Tile` / `Stat` (layout.tsx, page.tsx), work in progress `LiveLine`, `Blink`,
  `PulseDot` (motion.tsx), folding `Disclosure` / `Fold` (controls.tsx), keys `Kbd` and `Mono` (text.tsx), people
  `Avatar` / `Faces` and tones `Tone` (status.tsx, derived from api/types).
- Colours are tokens (`theme/tokens.stylex.ts`): a toned border is `okLine` / `warnLine` / `badLine` / `infoLine`,
  never an inline `color-mix`. Times, dates, counts and MB → GB go through `lib/format.ts`; chat app names come from
  `lib/companion.ts`.
- `src/test/architecture.test.ts` holds these lines (and every `ui/` export being used); it runs with the unit tests.
