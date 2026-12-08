# `@zoc-studio/frontend`

The React webview Tauri loads. Vite dev server in dev, a static bundle in prod.

The UI is being rebuilt against `new_disgn/` — the PNG renders are the visual
authority, `new_disgn/html/` is the measurement authority, and
`new_disgn/prompts/*.md` is the brief. Where the prose and the export disagree on
a number, **the export wins**; every such case is recorded in a comment beside the
value that survived.

## Design tokens

Values live in one place: [`src/styles/theme.css`](src/styles/theme.css).
[`tailwind.config.ts`](tailwind.config.ts) only names them.

The brief specifies Tailwind v4's `@theme`, which derives utilities from
`--color-*` automatically. This workspace is pinned to **tailwindcss 3.4.19** and
the v4 Vite plugin is not installed, so the tokens are `:root` custom properties
and the mapping is written out by hand. The utility names are the ones v4 would
emit — `bg-bg-2`, `text-text-1`, `border-border-2`, `text-on-accent` — so moving to
v4 is a config change, not a rewrite of the screens.

### Surfaces and lines

| Token              | Value     | Used for                     |
| ------------------ | --------- | ---------------------------- |
| `--color-bg-0`     | `#0b0c0e` | window background, backdrops |
| `--color-bg-1`     | `#101114` | page body, popup body        |
| `--color-bg-2`     | `#16181c` | cards, panels                |
| `--color-bg-3`     | `#1e2126` | controls, inputs, chips      |
| `--color-border`   | `#24262b` | card and region edges        |
| `--color-border-2` | `#34373e` | control edges, scrollbars    |

### Text

| Token            | Value     | Used for          |
| ---------------- | --------- | ----------------- |
| `--color-text-0` | `#f5f7f8` | headings          |
| `--color-text-1` | `#e9eaec` | body              |
| `--color-text-2` | `#9aa0a8` | secondary         |
| `--color-text-3` | `#6b7078` | meta, placeholder |

### Brand and status

| Token                  | Value      | Used for                            |
| ---------------------- | ---------- | ----------------------------------- |
| `--color-accent`       | `#35d0a5`  | brand, primary action, live state   |
| `--color-on-accent`    | `#07130f`  | any label sitting on an accent fill |
| `--color-add`          | `#3fb950`  | success, additions                  |
| `--color-del`          | `#f0616d`  | failure, deletions                  |
| `--color-warn`         | `#e3b341`  | caveats, approvals pending          |
| `--color-info`         | `#58a6ff`  | neutral information                 |
| `--color-violet`       | `#a277ff`  | tools, MCP                          |
| `--color-*-soft`       | tone @ 10% | callouts, result strips, chips      |
| `--color-diff-add/del` | tone @ 12% | diff row tints                      |
| `--color-backdrop`     | bg-0 @ 70% | modal scrim                         |

### Type

Two families, both tokens: `font-ui` (Inter) and `font-mono` (JetBrains Mono).
Nothing else is loaded, so `font-sans`, `font-serif` and `font-[…]` are guard
failures.

Sizes are **arbitrary values** — `text-[12.5px]`, `text-[10.5px]` — and the scale
is deliberately _not_ registered in the Tailwind config. The design is fractional
(9.5 / 10.5 / 11.5 / 12.5 / 13.5 / 14.5) and the HTML export writes exactly that,
so a t-shirt scale would need inventing names for sizes that already have numbers.
The allowed set is extracted from the export rather than from the brief's prose
(which lists sizes the export never draws and omits its three most common). Re-derive it:

```sh
grep -rhoE 'text-\[[0-9.]+px\]' new_disgn/html/ | sort | uniq -c | sort -rn
```

### Radii, geometry, motion

| Group    | Tokens                                                                                    |
| -------- | ----------------------------------------------------------------------------------------- |
| Radii    | `rounded-card` 10px · `rounded-control` 7px · `rounded-chip` 6px · `rounded-popover` 11px |
| Geometry | `h-titlebar` 40 · `h-statusbar` 26 · `h-dock` 238 · `w-sidebar` 252 · `w-rightpanel` 330  |
| Motion   | `duration-instant` 80ms · `duration-fast` 120ms · `duration-base` 180ms · `ease-out`      |

Chrome geometry is a named token rather than a literal because the QA checklist
(`06-polish.md` §6.5) measures those five numbers — a reflow bug should be a
one-line fix, not a grep for every `h-[40px]` in the tree. Content measures
(`--w-overview`, `--w-transcript`, `--w-composer`, `--w-activity`) stay CSS-only;
they are read once per screen, not composed into utilities.

### Rules the token layer already decided

- **Text on an accent fill is `text-on-accent`, never white.** White on `#35d0a5`
  sits near 1.9:1.
- **Every `bg-bg-3` fill is framed with `border-border-2`.** `bg-3` against `bg-2`
  is 1.4:1, which is not a visible edge on its own.
- **Tone backgrounds use the `-soft` variant**; diff rows use `--color-diff-*`.
- **Motion is opt-outable.** `@media (prefers-reduced-motion)` and
  `html[data-reduce-motion="true"]` both flatten durations _and_ disable the
  skeleton sweep's gradient — flattening a duration alone leaves it parked
  mid-bar.

## What enforces the above

Four guards, all glob-driven — a surface is covered the moment it is created, and
stops being covered the moment it is deleted. `src/__tests__/surfaces.ts` does the
discovery and asserts a floor, because a glob that matches nothing passes every
rule over it.

| Guard                    | Fails when                                                                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-tokens.test.ts`  | a raw hex/`rgb()`, `text-white`, an off-export type size, `text-sm`, a non-token font, a local `borderRadius:`/`transition:`, an off-token `duration-[Nms]` |
| `token-contrast.test.ts` | `theme.css` and `src/styles/tokens.ts` disagree, or any drawn pair drops below its WCAG threshold                                                           |
| `vocabulary.test.ts`     | user-facing copy says "project" where the glossary says "workspace"                                                                                         |
| `states.test.tsx`        | `AsyncBoundary` precedence inverts, or a reduce-motion opt-out is removed                                                                                   |

## Dev routes

Hash routes, lazily loaded, no shell around them:

- `#/dev/primitives` — every primitive in every state.
- `#/dev/states` — every _region_ in every state (loading / empty / error /
  loaded) in identically sized boxes, so a state that changes the height is
  visible by eye. `vitest.config.ts` sets `css: false`, so no test here can
  measure a rendered size — this page is how that is checked.

## Commands

```sh
pnpm dev        # vite
pnpm typecheck  # tsc --noEmit
pnpm test       # vitest run
pnpm test:perf  # mounted chat render/RAF budgets and streamed event preservation
pnpm build      # tsc -b && vite build
pnpm format     # prettier (a commit gate, not advice)
```

Nothing is done until `typecheck`, `test` and `build` all pass.

`test:perf` counts React commits and animation-frame requests in jsdom. It does
not measure browser frame timings or heap usage; those require a separate browser
harness.
