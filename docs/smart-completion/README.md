# Smart Completion — user guide

Smart Completion makes the editor's C# completion smarter **without sending anything anywhere**. Everything runs on your PC, inside the
program folder, and works offline. It has two layers; the second one is optional.

| Layer | What it does | Needs |
|---|---|---|
| **1 — Habits and patterns** | Orders the completion list by what you really pick, learns your coding style (braces, `var`, naming, …) and writes generated code in that style, and shows grey *ghost text* for common patterns (guard clauses, `INotifyPropertyChanged` properties, commands, repeated code, …). | Nothing. On by default. |
| **2 — Local model** (optional) | A small coding model (about 0.5–1.5 GB) completes the line or block you are typing. | A one-time download of the engine (~27 MB) and one model, or files you copy by hand. Off by default. |

Roslyn's own completion is never replaced: the list is only re-ordered, and if Smart Completion fails for any reason the normal list still works.

## Where things live (nothing is written outside the program folder)

```
<Kekenik Code folder>\
  data\
    smartcomplete\          learned style and habits (counters only — no source code)
    tools\llama\            the model engine (llama.cpp, llama-server.exe)
    models\                 downloaded models  (*.gguf)
    models\imported\        models you imported
    cache\downloads\        partial downloads (resumable)
    cache\llama\            the engine's scratch folder
    logs\llama-server.log   the engine's log of its last run
```

If the program folder is **not writable** (for example *Program Files*), Kekenik Code falls back to `%APPDATA%`. In that mode Smart Completion
still ranks and learns, but **downloading and running the engine is disabled**, and the settings page says why. Move the folder somewhere you can write to
(your projects drive, your desktop, a USB stick) to use a local model. Folder names with spaces or Persian letters are fine.

## Turning it on and off

*Settings ▸ Editor ▸ Smart Completion* (or the command **Toggle Smart Completion**, or the status-bar item).

* **Enable Smart Completion** is the master switch. When it is off nothing runs: no listeners, no index, no timers, no model process; the memory is released.
* **Learn my coding style**, **Rank suggestions by your habits**, **Inline (ghost text) suggestions**, **Pattern-based suggestions** and
  **Index the project for suggestions** can be switched separately. The project index is off by default and limited by *Project index memory limit*. The scan starts after the project has loaded, can be stopped from the status bar, and the option turns itself off if the app stopped during a scan.
* In **Power Save Mode** learning and indexing pause, and the model follows the policy you choose (*pause*, *stop the process*, or *allow*).

Using ghost text: `Tab` accepts, `Ctrl+→` accepts one word, `Alt+]` / `Alt+[` cycle, `Esc` dismisses. When the completion list or a snippet is active,
`Tab` keeps its usual meaning there.

**View learned style**, **Reset** and **Export** on the page show, clear or save what was learned. Exports contain counters only.

## Suggestions without a model

With *Pattern-based suggestions* on, ghost text is offered only where the code itself makes the continuation clear:

* fields and properties from constructor parameters (`_repo = |`), same-named assignments;
* `new |` after a declared collection or concrete project class;
* arguments that have the same name (and type) as the parameters (`Save(|`);
* a line that repeats the one above with one word changed (`_height = |`, `LastNameBox.Text = |`);
* MVVM accessors (`get => |`, `SetProperty(ref |`, `OnPropertyChanged(|`), commands, `PropertyChanged?.Invoke(this, |`;
* guard clauses, similar method bodies, enum `switch`, mappings, `Dispose`, and short continuations seen often in the project.

When it is not clear, nothing is shown. Suggestions that use names from other files need *Index the project for suggestions*.
While the completion list is open, ghost text shows only the rest of the **selected** item; `Tab` accepts the list item, a second `Tab` the rest.

**Why is nothing suggested?** Turn on *Record why suggestions are not shown*, type, and open the settings page again: it lists one short reason per source
(no code is recorded or saved).

## Using a local model

1. *Settings ▸ Editor ▸ Smart Completion ▸ Local Model*. Choose **Install engine** — the page shows the size and licence first. The download shows
   progress and speed; **Cancel** keeps the partial file and **Resume** continues where it stopped (also after closing the program).
2. Download a model (the recommended one is *Qwen2.5-Coder 0.5B Q8_0*, about 530 MB, Apache-2.0 — fastest on weak PCs). Larger models are better but slower and need more RAM;
   the table shows the licence, size, an estimate and, after a test, the speed measured on your PC.
3. Press **Use** on the model, turn on **Use a local AI model for inline completion**, then **Test connection**.

The engine and models are checked with a SHA-256 value that is built into the program; a download that does not match is rejected and deleted. **Verify** on a model you copied yourself only reports a mismatch; it never deletes your file.
The model server listens on `127.0.0.1` only, on a random port, with a random password that exists only in memory (handed to the engine through its environment, not its command line). It starts when the first suggestion is
needed and stops by itself after *Stop the model after being idle* (10 minutes by default), when you switch the feature off, and when the program closes.

### Installing by hand (no internet on the PC)

* **Engine:** download `llama-b13806-bin-win-cpu-x64.zip` from the llama.cpp releases page on another PC, unpack it, and copy **all files** (including `llama-server.exe`
  and the `.dll` files) into `data\tools\llama\` (not into a sub-folder). The page then says *manual engine*. It is used as is, without verification.
* **Model:** copy a `.gguf` file into `data\models\` (or press **Import…** to copy one in) and press **Refresh**. It appears as *Custom*; pick its prompt format
  (*Prompt format of custom models*) if it is not one of the listed families, press **Use**, then **Test connection**.

## Weak PCs (the default)

Out of the box the model gets little work: about 512 tokens of code (64 of them after the caret), no related declarations, single-line
suggestions of at most 24 tokens, 10 s time limit. The server runs below normal priority on at most 2 threads and always leaves a core free.
Values you already changed are kept. On a fast PC raise *Code sent to the model*, *Maximum suggestion length*, and switch on *Allow multi-line
suggestions* and *Send related declarations*.

## If something does not work

| You see | Meaning and what to do |
|---|---|
| *Local AI is disabled because the application folder is not writable …* | The program is running in fallback mode. Move the whole folder to a place you can write to. |
| *Not enough disk space* | The download needs room for the file plus a reserve. Free some space; the partial download is kept. |
| *download failed after 3 attempts …* | Network or proxy problem. Check the connection and press **Resume**. The Windows proxy and `HTTPS_PROXY` are used if set. |
| *… does not match the expected SHA-256* | A download: it was damaged and has been deleted — download again. A file you copied yourself: it is a different or damaged file; it is kept, replace it. |
| *Not enough free memory* | Close other programs, choose a smaller model or lower *Context size*. |
| *the model server rejected the request (authentication)* | The model process was replaced. Press **Stop**; it starts again on the next suggestion. |
| *The model engine cannot run on this system* | The engine needs 64-bit Windows 10 or newer. |
| *Antivirus software may have blocked or removed the engine* | Add the program folder to the antivirus exceptions and install the engine again. |
| *no suggestion: timeout* in the status bar | The model did not answer within *Give up after*. Less code is sent next time. If it stays, raise the limit or lower *Code sent to the model*. |
| *model off* / *model paused* / *model loading…* in the status bar | Why there is no model suggestion right now. |
| The first suggestion is slow, later ones are fast | The model is loading. A weak PC may need several seconds; raise *Give up after* if suggestions never appear. |
| Ghost text never appears in a tab that was already open | Reopen the tab once after switching the feature on. |
| *Learned style file was corrupt and has been reset* | The file was damaged (for example by a crash); a backup was tried first. Nothing else is affected. |

The engine's last log is `data\logs\llama-server.log`. It never contains your code, but it can contain file names.

## Privacy

* No telemetry and no network access except the one-time downloads you start yourself (GitHub for the engine, Hugging Face for models).
* Learned data are counters and 32-bit hashes; no identifier or line of your code is written to disk. Prompts for the model are sent only to the local process.
