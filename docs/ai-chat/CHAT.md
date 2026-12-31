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

## Context: what goes with a message
| Write | Attaches |
|---|---|
| `#file` · `#file:src/A.cs` · `#file:"My Folder/پنجره.xaml":10-30` | a file or lines of it |
| `A.cs:42` · `Views/Main.xaml:10-30` | the same; one line brings 15 lines around it |
| `#folder:Views` | the file list and code (cut at about 40 000 characters) |
| `#selection` | the selected code |
| `#symbol:MainViewModel.Save` | the declaration (language server, else the local index) |
| `#errors` | errors and warnings, with code around the first five |
| `#solution` | projects, frameworks, references, packages, source files |
| `#git-diff` | `git diff HEAD` (untracked files are not in it) |
| `#terminal` | the terminal selection, else its last lines |

Type `#` for completion; drag files, folders or tabs from the Explorer and the tab strip onto the box.

**Added without asking** (shown, removable, and cut first when space is short): the current file or selection (the dashed
chip; × leaves it out of the next message), its View / ViewModel / code-behind, and up to two files the question names.

**Context** under the box shows every part with its token count, what was cut or does not fit, and the exact text.
The budget follows the chosen model: 60 % of its window, at most 24 000 tokens, and below its tokens-per-minute limit.

## From the editor
*Add to AI Chat / Explain with AI / Fix with AI*: the editor's context menu, the lightbulb (also on squiggles), Problems
and Build (context menu), the debugger's exception banner, and Binding Errors. *Fix* and *Explain* send at once, in the
language you last wrote in.

Answers: `File.cs:42` is a link (workspace files only).

## What is never sent
* `.env*`, `secrets.json`, keys and certificates (`*.pfx`, `*.pem`, `*.key`, `*.snk` …), publish settings.
* Files matching **`.aiignore`** in the workspace root (`.gitignore` syntax).
* Values that look like secrets are replaced by `«redacted»` in everything sent: tokens, private keys, passwords,
  connection strings. This is pattern matching, **not a guarantee**: look at *Context* before sending sensitive code.

## .NET expertise
The system prompt is versioned and editable (*Context ▸ System prompt*, *Reset to default*). Every request states the
projects' `TargetFramework` / `LangVersion` and what must not be used there. Short notes on C# 15, runtime async, WPF and
EF Core 11 (`src/features/ai/dotnet/knowledge.ts`) are added only when the question is about them **and** the project can
compile them. Quality check: [EVALUATION.md](EVALUATION.md).
