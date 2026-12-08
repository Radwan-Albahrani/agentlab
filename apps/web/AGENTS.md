# Hub web app

The hub follows `DESIGN.md` next to this file: read it before changing anything. Screens (`src/screens`, `src/shell`)
compose `src/ds` only; `src/ds` builds on the liquid-glass-ui kit, and a part the kit lacks goes into the kit.

Before using ui-sdk (in the kit or `src/ds`), follow the ui-sdk skill (`.claude/skills/ui-sdk/` at the repo root) and
read `node_modules/@ui-sdk/react/docs/llms.txt`. To build a new component, also search
`node_modules/@ui-sdk/react/docs/core.md` by heading, and read `rendering.md` next to it.

- The kit comes from `liquid-glass-ui-sdk`; after a kit change, `bun install` here picks it up.
- What the hub answers is typed by `@agentlab/core` (`hub*.ts`, and Docket's, the jobs' and the channels' own),
  imported with `import type` only; never declare one of those shapes here (`scripts/boundaries.ts` checks both).
  Rules the backends check too (trigger words, channel and watch states, Docket's roles, identifiers and uploads, the
  chat-app registry, the :shortcode: table) come as values from core's `*-rules.ts`, `chat-apps.ts` and `emoji.ts`,
  which import no Zod; never copy one.
- Data comes through hooks in `src/api/` (React Query); `src/lib/` is pure: times, dates, counts and sizes go through
  `lib/format.ts`, chat app names and what each app does differently through `lib/companion.ts`.
- `tests/web/app/unit/architecture.test.ts` holds these lines (and every `ds/` export being used); it runs with the unit tests.
- Browser tests are `tests/web/<area>/e2e/<area>.spec.ts`, one file per area of the hub, against throwaway hubs over
  fixture data (`apps/web/test.sh e2e <spec>`). Run one file at a time. A test runs on a desktop; `@phone` runs it on a phone instead,
  `@webkit` or `@keyboard` in phone WebKit too, and `@one-theme` in dark only.
