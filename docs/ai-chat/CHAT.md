# AI Chat

Open with the chat icon on the right stripe, **Ctrl+Alt+I**, or *Find Action ▸ AI Chat*. Nothing of it is loaded until then.

## First use
Code leaves the computer. The panel lists every provider with its privacy policy; a provider is used only after you tick it.
Enter keys there (stored encrypted, never shown again). Your own OpenAI-compatible servers are added in
`data/ai/providers.json` (see HANDOFF.md) and still need the tick.

## Writing
* **Enter** sends, **Shift+Enter** new line, **Esc** or Stop cancels, **↑ / ↓** earlier prompts of this chat.
* **Shift+Space** after a Persian letter types a half-space.
* The paperclip attaches the selection (or the current file). Files that usually hold secrets (`.env`, keys, certificates)
  are refused; check everything else yourself before sending.
* Model: **Auto** switches to another model on failure and says so; a chosen model never switches.
* **Edit** resends from that message (later ones are replaced). **Regenerate**, also with another model.

## Persian
Every paragraph, list item and table cell gets its own direction (right-to-left when it starts with Persian, or at least 35 %
of its words are Persian; identifiers and paths do not count). Code, paths and identifiers stay left-to-right. Text size:
panel menu ⋮ ▸ Larger / Smaller Text, or Settings ▸ AI ▸ Chat.

## Chats
Saved per workspace in `data/ai/chats/`. History button: search, open, rename, delete, export to Markdown. Opening another
chat or starting a new one stops a running answer.

## Safety
Answers are Markdown without raw HTML; images are never loaded; links ask before opening the browser.
