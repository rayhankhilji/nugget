# Craft pass: before and after

The same fixture day (`apps/desktop/e2e/fixtures/day.mjs`), 1440×900 with Mac labels, light and dark.
Regenerate with `SHOTS_SET=review SHOTS_PHASE=before|after node apps/desktop/e2e/brand-screens.mjs`.

| View | Before | After |
| --- | --- | --- |
| Home | `before/home-{light,dark}.webp` | `after/home-{light,dark}.webp` |
| Chat (6 messages, live status) | `before/chat-*` | `after/chat-*` |
| Quick ask | `before/quickask-*` | `after/quickask-*` |
| Needs you | `before/needs-*` | `after/needs-*` |
| ⌘K | `before/cmdk-*` | `after/cmdk-*` |
| Connections | `before/connections-*` | `after/connections-*` |
| Account | `before/account-*` | `after/account-*` |
| Onboarding | `before/onboarding-*` | `after/onboarding-*` |

Motion clips are in `../motion/` (`SHOTS_SET=motion`): `approve-undo.mp4`, `cmdk.mp4`,
`quickask-stream.mp4`, `sidebar-nav.mp4`.

## The locked type ramp

Geist everywhere. Fraunces is used only for the Home greeting and onboarding headlines.

| Size | Use |
| --- | --- |
| 12 | meta, captions |
| 13 | dense rows, controls, tables |
| 14 | UI default |
| 15 / 1.55 | body |
| 16 / 1.6 | conversation and the brief |
| 20 / 600 | section heading |
| 28 / 600, −0.02em | page title |
| 44 Fraunces | Home greeting |

Geist Mono is for times, counts, IDs and shortcuts.

## Elevations, exactly three

- **Canvas:** no shadow.
- **Raised:** a hairline plus the faintest shadow.
- **Floating:** frosted glass with a deep, soft shadow. Used for ⌘K, Quick ask, toasts and menus.
