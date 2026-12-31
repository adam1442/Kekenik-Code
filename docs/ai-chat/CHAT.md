# AI Chat

Open with the chat icon on the right stripe, **Ctrl+Alt+I**, or *Find Action ▸ AI Chat*. Nothing of it is loaded until then.

## First use
Code leaves the computer. The panel lists every provider with its privacy policy; a provider is used only after you tick it.
Enter keys there (stored encrypted, never shown again). Everything else (your own OpenAI-compatible servers, priority,
limits, import / export, usage, the master switch, deleting all data) is under Settings ▸ AI — see README.md.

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

## Edit and Agent modes

The mode picker under the message box:

* **Ask** — answers only.
* **Edit** — the model proposes changes to the files you attached (and the active file). Works with every model.
* **Agent** — the model can also read and list files, search, look up symbols and problems, and ask to run
  `dotnet build` / `dotnet test`. Every step is shown as it happens; **Stop** ends it at once. A turn is limited to 14 model
  rounds, 40 tool calls, about 150k tokens and 5 minutes (time spent waiting for your approval does not count).
  With no tool-capable model it falls back to proposing edits as text.

**Nothing is written until you accept it.** Each file shows its diff: Accept / Reject per change, per file or for all, and
**Open diff** for the full comparison. One Accept is one undo step (also *Undo Last Workspace Edit*; Ctrl+Z in open files).
Edited files stay unsaved in the editor (up to 12 per Accept); new files are written and opened. **Revert turn** puts back
everything that turn applied. If a file changed after the proposal, it is not touched and the panel says so.
Regenerate / Edit message is refused while a later turn has applied changes (revert it first).

After an Accept, new C# errors are listed with **Suggest a fix** (at most two rounds). Your learned coding style
(smart completion) is told to the model.

**Apply** on a code block shows the same diff; a fragment is first merged into the file by an Edit turn.

**Inline (Ctrl+I, or "Edit with AI (inline)" in the context menu):** describe a change for the selected lines; the diff
appears in the editor with Accept / Reject. (Monaco's suggest list stays on Ctrl+Space.)

### What the tools can reach

Only the open folder: `..`, absolute paths, links and junctions leading out, secret files, `.aiignore`d files and `.git` are
refused; `bin`, `obj` and `node_modules` are never edited. Secrets are replaced before anything is sent. Text in your files
is passed to the model as data, not as instructions — no prompt can guarantee a model obeys that, which is why writing needs
your Accept and running needs your **Allow**. `dotnet build` / `test` run project code, use the files saved on disk, and are
refused in Restricted Mode. Project files and scripts get an extra warning in the review.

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
