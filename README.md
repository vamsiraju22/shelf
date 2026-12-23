# Shelf v9.5.0

A Chrome extension (Manifest V3) for research: capture things from any web page once, arrange them on a whiteboard, and export them.
Everything is stored on your device (`chrome.storage.local`). Nothing is sent anywhere.

## Assignment 2 at a glance

**Demo video:** _YouTube link goes here_

| Requirement | Where it is |
|---|---|
| Chrome extension from Session 1 | This repo (Shelf, Manifest V3) |
| Connected to a free LLM | Gemini Flash Lite (`gemini-3.5-flash-lite`), optional Claude Haiku: `board/llm.js` |
| Streaming | SSE via `streamGenerateContent?alt=sse`, read chunk by chunk in `readSSE()`: `board/llm.js` |
| JSON that follows a schema | `NOTE_SCHEMA` (plus caption/board/tag schemas) and a built-in validator: `board/llm.js` |
| Validate every reply, retry once with the error | `runSchemaLoop()` sends the exact validation errors back in a second turn; after that it stops and hands off to a person |
| Busy server (503 "high demand") | Retries with backoff (1s, 3s), then falls back to the backup model `gemini-3.1-flash-lite`, with a status line in the panel: `streamWithFallback()` in `board/llm.js` |
| Baseline task set on two models | `bench/tasks.json` (12 notes), `node bench/run.js` |
| Results table in the repo | `bench/RESULTS.md` (copied below) |

Results (real run, 12 tasks each):

| Model | Tasks | Success (right category) | Valid JSON, 1st try | Valid JSON, after 1 retry | Retried | Avg latency | Median latency | Avg first token | Cost / task | Total cost |
|---|---|---|---|---|---|---|---|---|---|---|
| gemini-3.5-flash-lite | 12 | 92% | 100% | 100% | 0 | 0.77s | 0.74s | 404ms | $0.00042 | $0.0050 |
| gemini-3.1-flash-lite | 12 | 92% | 100% | 100% | 0 | 1.49s | 1.56s | 1084ms | $0.00032 | $0.0039 |

Both models returned valid JSON first time on every task, so the retry never fired in the real run.
`node bench/run.js --mock` and `node bench/try-llm.js --mock analyze` force a bad first reply to show the retry working.
`node bench/try-llm.js --mock --busy analyze` fakes a busy main model to show the 503 retry and the fallback.

**API keys:** never in the repo. The benchmark reads `GEMINI_API_KEY` from a local `.env` (gitignored; see `.env.example`). The extension asks for the key in its panel and keeps it only in `chrome.storage.local`.

## v9.5.0 — selection bar and floating widget fixes

- **Selection bar**: one row, with Clip at the end. It sits above the first selected line (below the last one if there is no room) and follows the text as you scroll, so it no longer covers what you selected. Each swatch previews its style.
- **Floating widget is a real on/off switch** (popup or `Ctrl+Shift+K`). Off removes it from the screen in every tab and stays off after a reload; on opens the panel. The ✕ on the panel still shrinks it to the small pill.
- **The pill goes into any corner**, stays in that corner when the window is resized, and the panel always opens at full size from there.

## v9.4.1 — whiteboard always opens in a visible window

Some Chromium browsers (Dia, Arc) keep extra hidden windows for their own UI. Opening the whiteboard with a bare `tabs.create()` could put it in one of those, so nothing seemed to happen. Now Shelf:

1. Opens the board in the last focused **normal** browser window, and only reuses an existing board tab if it sits in a normal window.
2. Opens a new normal window if no such window is available.
3. From the toolbar popup, opens the board directly if the background worker does not answer.

## v9.4.0 — busy-server retry and backup model

Gemini sometimes answers `503 The model is experiencing high demand`. That is the server being busy, not a bad request, so Shelf now:

1. **Retries with backoff** on the same model: waits 1s, then 3s (or the server's own Retry-After, capped at 8s). This covers HTTP 500/502/503/504, Claude's 529 "overloaded", and the same errors when they arrive in the middle of a stream.
2. **Falls back** to the backup model `gemini-3.1-flash-lite` (2 tries) if the main model `gemini-3.5-flash-lite` is still busy. A retired model (HTTP 404 "no longer available", e.g. an old saved `gemini-2.5-*` setting) goes straight to the backup.
3. **Says what is happening** in the panel: "Gemini is busy right now (HTTP 503). Retrying in 3s… (try 3 of 3)", then "Switching to the backup model gemini-3.1-flash-lite…". When the backup answers, the reply's footer says "backup model gemini-3.1-flash-lite". If both are busy: "Gemini is overloaded right now (tried …). Please try again in a minute."

Bad keys, 400s and 429 quota errors are not retried here (they would just fail again); the existing quota handling is unchanged. The busy-retry sits under the schema loop: schema retries fix bad JSON, busy-retries handle a busy server. Gemini 2.5 models are not used: Google returns 404 "no longer available to new users" for them.

Try it offline: `node bench/try-llm.js --mock --busy analyze`.

## v9.3.2

Streaming text is now strictly letter by letter (no word-sized jumps): ~60 characters/second, easing up to at most 120 characters/second only when the model's reply arrives faster than it can be shown.

## v9.3.1 — steady streaming text

Answers and summaries in the side panel now type out at a steady reading pace (~70 characters/second, never mid-word) with a blinking cursor, regardless of how the network delivers them. If the model gets ahead, the reveal speeds up gently (max 180 characters/second) so a reply that arrives all at once still reads as live typing. Sources, cost, topics and takeaways appear after the text finishes.

## v9.3.0 — AI chat side panel

The ✨ AI toolbar button now opens a **docked chat panel on the right** (the board shrinks to make room) instead of a popup.

- **One chat per board**, saved on this device (`chrome.storage.local`, key `shelfChats`). Switching boards switches the chat.
- **Header:** trash icon deletes the current board's chat (asks first; other boards are untouched), gear changes model/key, ✕ closes.
- **First time:** if there's no key, the panel shows "Connect an AI model" (pick Gemini or Claude, paste the key, Save and start). The key is detected from its format and stored only on this device.
- **Empty chat:** a "Summarise this board" card plus suggestion chips.
- **Conversation:** summary (Summary, Topics covered, Key takeaways) and questions live in the same thread. Answers keep the Answer / From your board / Going deeper layout with clickable `C#` citations, web sources, and cost. "Try next" follow-ups are tappable chips.
- **Composer:** "Look at" whole board or selected cards, "Search the web" switch (auto-falls back if the key has no search quota), Enter to send, Shift+Enter for a new line, Stop while streaming.
- The per-card ✨ popup (tag one card) is unchanged.

## v9.2.3

- Board AI panel reads top-down: **Summary**, then **Topics covered** (chips), then **Key takeaways** (the bullet list, now labelled).

## v9.2.2

- Fix: asking a question failed with `HTTP 429 quota exceeded` on keys with no web-search quota (the summary worked because it doesn't search). If a question fails with search on, Shelf now retries once without web search, unticks the box and says so. A plain 429 shows a clear "out of quota, wait a minute" message.

## v9.2.1

- The AI panels now show the running build (e.g. `v9.2.1`) next to the title, so you can tell at a glance whether Chrome loaded the right copy.

## v9.2.0 — Ask no longer stops at "I'm not sure"

- The Ask prompt is board-first, not board-only: your cards personalise and ground the answer (cited `C#`), but a thin board no longer ends in "not sure". The model answers the question fully and keeps the two sources separate: **Answer → From your board → Going deeper (general knowledge) → Try next**.
- **Search the web** (checkbox, on by default): Gemini uses Google Search grounding, Claude uses its web-search tool. The query is built from your question plus the board's topic, and the sources are listed under the answer as links.
- Longer answers allowed (2048 tokens) so explanations aren't cut off.

## v9.1.0 — tags on every card + smarter Ask

- **Tags now show on every card.** Notes and highlights never drew tag chips (only text, link, template and image cards did), so AI tags looked like they were missing. All cards now show them as `#tag` chips.
- **Ask the board (✨ AI → "Ask a question").** It now reads the real cards (numbered C1, C2, …) instead of a short summary, and works without pressing "Summarise" first. A built-in pre-prompt makes answers grounded (cite the card, never invent facts), plain-English, and consistently structured: **Answer → Key points → Not on your board → Try next**. Citations like `C3` are clickable and jump to that card. Choose "whole board" or "only selected cards", or tap an example question.

## v9.0.0 — AI analysis (Assignment 2)

Select any card and click **✨** → a panel streams a structured analysis of the note.

- **Models:** Claude Haiku 5.5 (`claude-haiku-5-5`) or Gemini Flash Lite (`gemini-3.5-flash-lite`). Pick in the panel and paste your own API key (stored only in `chrome.storage.local` on your device; never in the repo).
- **Streaming:** replies arrive over SSE and appear in the panel token by token (`board/llm.js`, plain `fetch`, no build step).
- **JSON schema:** every reply must be one JSON object matching `NOTE_SCHEMA` (title, summary, key_points, tags, category, sentiment, confidence). It is parsed and validated with a small built-in validator (types, required, enums, lengths, ranges, no extra fields).
- **Retry once:** if the reply is not valid JSON or fails the schema, the exact validation errors are sent back to the model in a follow-up turn, once. If it still fails the panel shows the errors; nothing is applied.
- **Apply:** valid results can add the suggested tags to the card (`item.ai` keeps the full JSON).

### Benchmark

```bash
GEMINI_API_KEY=... node bench/run.js     # real run on two Gemini models (+ Claude Haiku if ANTHROPIC_API_KEY is set), writes bench/RESULTS.md
node bench/run.js --mock                                       # offline harness check, no API calls
```

Task set: `bench/tasks.json` (12 notes). Models compared: `gemini-3.5-flash-lite` vs `gemini-3.1-flash-lite`. Results table: `bench/RESULTS.md`.

## Install / update

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose this folder (`shelf-v9.0.0`).
3. Refresh any web pages that were already open, so the floating widget loads.

> **Your data belongs to the folder you load.** Chrome gives each unpacked folder its own extension ID, so a new
> folder starts with empty boards. Before switching: open the whiteboard, **Your Boards → Export all boards**,
> then **Import boards** in the new version. Or copy the changed files into the folder you already use and reload.

## Earlier: what changed in 8.8.6

- **Undo** in the top toolbar is now icon-only (↶). It is grey when there is nothing to undo and black when there is. Hover for what it will undo.
- **Export** keeps the full "Export ▾" button, as in earlier versions.
- Everything else is as in 8.8.4.

## Everything in this version

### Capture (from any web page)
- **Floating widget** (show or hide with `Ctrl+Shift+K`; on a Mac that is the Control key). Drag it, resize it, shrink it to a pill with ✕.
  It always stays on screen, even if the window gets smaller than where you left it.
- **Note box** in the widget: type a note, paste a link or a screenshot. Auto-tags from the text.
  `⌘B`, `⌘I`, `⌘U` mark **bold**, *italic* and underline (shown as `**bold**`, `*italic*`, `__underline__`
  while typing; the card on the board shows real formatting).
- **Screenshot** of the visible page and **Region crop** (drag a box). The widget hides during the capture and comes back.
- **Clip text**: save selected text.
- **Highlighter**: highlight text on the page in a pen, highlighter, glitter or marker style (1–2 colours). Highlights are
  saved to the current board as their own cards, with the page and time.
- **Right-click menu** and keyboard shortcuts: `⌘⇧S` screenshot, `⌘⇧X` clip, `⌘⇧E` open the board.
- **Popup** (toolbar icon): quick save and board switcher.
- Typing in the widget never triggers the page's own shortcuts (for example YouTube play/pause).

### Whiteboard
- **Cards**: notes, text, links, images, screenshots, highlights, templates. Drag to move, drag the corner to resize.
- **Sections (frames)** that carry the cards inside them when moved.
- **Arrows** with labels and dashed style. They follow their cards and can be deleted.
- **Select / Hand tools** (`V` / `H`, or hold Space). Drag a box to select several items; Shift-click to add or remove;
  `⌘A` selects all. Move, resize, align, stack, tidy, duplicate or delete the group.
- **Text formatting** on notes: a small bar above the card with **B**, *I*, <u>U</u>, bullet list and clear formatting,
  plus `⌘B` / `⌘I` / `⌘U`. Pasting inserts plain text.
- **Smart placement**: new items go into the first free gap in the columns you arranged, not to the bottom of the board.
  New items never land on top of existing ones.
- **Reset Grid** keeps your columns and order and only fixes spacing, alignment and overlaps. Sections keep their cards.
- **Undo** (toolbar icon, or `⌘Z`): steps back through your last 30 actions. After Reset Grid the bottom toast stays for 30 seconds.
- **Recycle bin** (bottom right): drag cards or sections onto it. Deleting is undoable.
- **Back to page** button returns to the web page you came from.
- **Zoom**: calm trackpad pinch/scroll zoom, plus +, − and Fit All.
- Drags and resizes always end when you let go (also if you release outside the window).

### Boards
- Several boards. **📌 board name → Your Boards** to switch, create or delete.
- **Delete a board** with the 🗑 on its row (asks to confirm; Undo brings it back for a few seconds). You can't delete your last board.
- The page title and address use the board name (for example `board.html#/my-trip`).

### Export and import
- **Export ▾**: PDF, Word (.doc, editable), HTML document (all in the order you captured things),
  Whiteboard as HTML, and Backup JSON (full data of the current board).
- **Your Boards → Export all boards** saves every board in one `.json` file.
- **Import boards** (in Your Boards and in the Export menu) reads either file type and creates **new** boards,
  so nothing you already have is touched.

### Design
- Black and neutral palette throughout; no green.
- Keyboard focus outlines and reduced-motion support.

## Known limits

- Not tested by automated tests in real Chrome for every site; some pages with a strict Content-Security-Policy may block the glitter and marker highlight styles.
- Highlights re-apply after a page reload only when the text sits in a single text node.
- Group **Duplicate** copies cards only (not sections).
- If you reload the extension, refresh open web pages so the widget reconnects.
- The popup and the floating widget board lists can switch and create boards but not delete them (delete is in the whiteboard's Your Boards).

## Folder layout

- `manifest.json`: extension definition and shortcuts
- `bg/sw.js`: service worker (storage, boards, screenshots, placement)
- `content/guard.js`, `content/cs.js`: widget and page highlighting
- `board/`: the whiteboard page (`board.html`, `board.css`, `board.js`)
- `popup/`: toolbar popup
- `icons/`
