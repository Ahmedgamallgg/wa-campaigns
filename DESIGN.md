# Sadaa design system

Sadaa (صدى, "echo") sends WhatsApp campaigns for Egyptian shops and brings the replies back into one inbox.
This file is the source of truth for the UI. The design canvas boards and `public/index.html` follow it.

Reference: the Intercom design analysis in VoltAgent/awesome-design-md (customer messaging). We take its restraint,
hairline cards, weight-500 headings and "one place where colour enters". We do not take its cream canvas, its
orange, or its proprietary font. Polish rules come from unslop (CC BY 4.0, @heydamir).

## Direction

| | |
|---|---|
| Product | Sends WhatsApp campaigns for Egyptian shops and brings the replies back to one inbox |
| Character | calm, exact, a little warm |
| World | a shop counter: price lists, receipts, and the phone that keeps buzzing |
| Moments | (1) the chat thread, a real-looking WhatsApp conversation with the campaign and the reply; (2) the send timeline, messages per hour across the day; (3) each number drawn as a phone card with its warm-up and health |
| Signature | the echo arcs from the logo. They mark a conversation that got a reply and sit next to reply rates. Nowhere else |

## Layout

- App shell: dark graphite sidebar 248px, light content area. Content padding 32px, max width 1360px.
- Sidebar: wordmark at the top (mark + "Sadaa" + "صدى"), nav rows 36px tall with 2px gaps, icon column 18px,
  then a "Numbers" health block pinned to the bottom.
- Page header 64px: title left, at most one primary and one secondary action right, overflow in a "···" menu.
- Every screen has one moment that takes the most space and the only rich colour. Everything else is quiet.
- Grids get rhythm: compact stats in a row above one wide chart, or a wide panel next to a narrow list.
  Never three equal cards doing the same thing.
- Mobile (< 760px): the sidebar becomes a 56px top bar with a menu button and a drawer; panels stack in reading order.

## Colour

Light content area (graphite ramp):

| Token | Value | Use |
|---|---|---|
| `--bg` | `#FAFAFA` | page |
| `--card` | `#FFFFFF` | cards, panels |
| `--raised` | `#F4F4F5` | inputs, active rows, table header |
| `--line` | `rgba(23,23,23,.08)` | hairlines, card borders |
| `--line-strong` | `rgba(23,23,23,.16)` | input borders, secondary buttons |
| `--text` | `#171717` | primary text |
| `--text-2` | `#525252` | secondary text |
| `--text-3` | `#6B6B6B` | meta, captions (4.9:1 on white) |

Sidebar (dark graphite): `--side-bg #141415`, `--side-raised #232325`, `--side-line rgba(237,237,237,.08)`,
`--side-text #EDEDED`, `--side-text-2 #A1A1A6`.

Accent, the only brand colour, is **Ink** (chosen 2026-12-09, replacing teal `#0E7A5F`, which sat 8° from WhatsApp's teal):
`--accent #18181B` (white text 17.7:1), `--accent-h #3F3F46` (hover), `--accent-ink #18181B` (accent as text),
`--accent-soft #F1F1F2` / `--accent-tint #F7F7F8` (selected rows, active nav), `--accent-line #D4D4D8`.
Ink carries no hue, so colour on a screen comes only from content and meaning.
The accent covers a few percent of a screen: the primary button, the selection, one key figure, the current bar in a chart.

Semantic, toned down: warning `#B54708` on `#FFFAEB` border `#FEDF89`; error `#B42318` on `#FEF3F2` border `#FDA29B`;
info `#1849A9` on `#F5F8FF` border `#D1E0FF`; success `#067647` on `#ECFDF3` (OK chips, "all good" notes, never brand). Used only for meaning (resting, logged out, warming up).

Chat moment colours (inside the thread only): wallpaper `#EFEAE2`, outgoing bubble `#D9FDD3`, incoming `#FFFFFF`,
bubble text `#111B21`, bubble meta `#54656F`. These belong to the conversation and nowhere else.

Charts: neutral steps (`#D4D4D8`, `#A1A1AA`) for history, the accent only for "now" or the series that matters.

Banned: hue-to-hue gradients, glows, coloured shadows, gradient text, WhatsApp green `#25D366`.

Dark mode: content area uses the dark graphite ramp (`#141415` page, `#19191B` card, `#232325` raised,
`#EDEDED / #A1A1A6 / #85858B` text). Accent flips to `#EDEDED` fills with `#141415` text (15.7:1); accent soft `#2A2A2E`; success text `#75E0A7` on `#0F2A1E`.

## Type

- Latin: IBM Plex Sans. Arabic: IBM Plex Sans Arabic (same design, real weights). Figures and meta: IBM Plex Mono.
- Weights 400 and 500, 600 for rare emphasis. Never 700+.
- Scale: 12 meta (mono welcome) · 13 captions · 14 body/nav · 16 card titles · 20 panel figures · 28 page title · 40 the one hero figure.
- Arabic body 15–16px, line-height 1.7, letter-spacing 0, no italic.
- Sentence case everywhere. No uppercase tracked labels.
- Numbers: `font-variant-numeric: tabular-nums`, Western digits (0–9) everywhere, one format (`1,188`, `15%`, `10:14`).

## Shape and depth

- Radius: chips 999px (status only), controls 8px, cards 12px, panels and dialogs 16px. Inner radius = outer − padding, min 4.
- Depth on light: hairline border plus `0 1px 2px rgba(0,0,0,.05)`. Floating things (dialogs, menus): `0 8px 24px rgba(0,0,0,.08)`.
- Spacing on a 4px grid: 4, 8, 12, 16, 20, 24, 32, 40, 48, 64.

## Components

- Buttons: primary = accent fill, white text, 40px tall (36 in dense rows); secondary = white, `--line-strong` border, text colour; danger = white, error border and text. One primary per view.
- Status chip: 22px tall, tinted background + dot + label (Ready, Warming up, Resting, Logged out, Scheduled, Sending, Paused, Completed, Draft). The dot is the only decorative dot allowed, because it is real state.
- Stat: label (13, `--text-3`), figure (20–28, mono tabular), change with what it compares to ("+4 vs yesterday"). No sparklines.
- Inputs: label above, 40px tall, `--raised` fill or white with `--line-strong`; helper below; error text below in error colour.
- Icons: lucide paths, 18px, stroke 1.5, colour of the text role. No emoji in the interface (emoji inside a customer's message is content and stays).
- Echo arcs signature: two concentric arcs (lucide-like "radio" half), 14px, accent-ink, next to replied conversations and reply rates.

## Copy

- Plain words, no exclamation marks, no trailing periods on labels and buttons, no hype ("AI-powered", "magic", "supercharge").
- At most one middle dot (·) per line. No em-dashes in the interface.
- Say what changed and why: "5 sends failed in a row, so Sadaa stopped using this number until 11:20".
- AI output is labelled for what it is: "Suggested reply, check it before sending". Never a sparkle icon.
- Arabic punctuation in Arabic text (، ؟). Mock data uses plausible Egyptian names and numbers.

## Motion

One curve `cubic-bezier(0.22, 1, 0.36, 1)`. Hover/press 150ms, menus 200ms, sheets 320ms. Transition colour,
background, border, opacity and transform only. No pulsing, except the live "Sending" dot. Respect `prefers-reduced-motion`.
