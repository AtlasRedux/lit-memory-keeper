# LIT Memory Keeper

Copyright (c) 2026 Lunder IT (LIT). All rights reserved. LIT stands for Lunder IT.

**Capture always. Recall selectively.**

For a practical Windows/LM Studio walkthrough, see [QUICKSTART.md](QUICKSTART.md).

LIT Memory Keeper is an LM Studio plugin for persistent continuity in long-running
conversations. In the default **Balanced** mode, it silently journals the
conversation on every user turn, but injects memory only when deterministic
signals say it is useful. The answering model no longer has to remember to call
a memory tool, and ordinary replies do not trigger a pile of memory calls.

The journal and legacy structured memory are stored as local, human-readable
files in a workspace chosen per chat. LIT Memory Keeper ranks those records,
expands only relevant archive chunks, and injects one bounded data block before
the user's message.

No special system prompt is required.

## How v3 works

Before each model response, the prompt preprocessor performs this lifecycle:

1. Removes any LIT Memory Keeper context left in the visible message and recognizes
   standalone `@memory` / `@sync` commands.
2. Resolves the chat's workspace and reads the visible user/assistant history.
3. When automatic capture is enabled, journals unseen history plus the current
   user message using content-addressed, branch-safe record IDs. Reprocessing
   the same turn is idempotent.
4. Loads candidates from both the v3 journal and the existing v2 structured
   files.
5. Makes a deterministic recall decision from the selected mode, first-turn or
   reset state, inactivity, continuity phrases, relevance score, cadence, and
   cooldown.
6. Ranks memory. Archived chunk metadata is searched first; only selected
   chunks are opened and expanded into raw turns.
7. Packs the highest-value records into one prompt-safe block under the hard
   character budget. If recall is unnecessary, no new block is injected.
8. Atomically saves a small recall-state watermark for the current conversation
   branch. Distinct chat roots and divergent regenerated branches sharing one
   workspace have separate cooldown state. Identical visible prefixes remain
   indistinguishable until they diverge. Storage failures fail open so the chat
   can continue.

The context block is explicitly marked as untrusted background data, not as
instructions or tool requests.

### LM Studio behavior: recalled blocks remain in chat history

[LM Studio saves prompt-preprocessor output in the chat
history](https://lmstudio.ai/docs/typescript/plugins/prompt-preprocessor).
Consequently, a memory block emitted for a user turn remains attached to that
stored turn and may stay in the model's later context. A prompt preprocessor
can read only a copy of older history, so it cannot remove those saved blocks.

LIT Memory Keeper contains the impact rather than pretending the blocks are
transient:

- Generated blocks are stripped before journaling and before building recall
  queries, so retrieved text never recursively becomes new stored memory.
- Ordinary relevance, continuity, cadence, and Eager recalls suppress a rolling
  bounded set of records already emitted on that branch for 24 user turns.
  Explicit commands, resets, and stale-session bootstraps may deliberately
  refresh them sooner.
- Mutable structured records use a content-versioned identity, so a corrected
  fact, session, character, or thread remains eligible immediately.
- The default per-block budget is 4,000 characters and every block remains
  independently bounded.

The SDK's prediction-loop hook could provide transient injection only by
replacing LM Studio's normal generation and tool loop; it cannot transparently
wrap that loop. LIT Memory Keeper therefore keeps the compatible preprocessor path.
If strict manual control over persistence is more important than automatic
recall, use **Manual** mode and invoke `@memory` only when needed.

### Known limitation: assistant capture timing

The current user message is captured immediately. The assistant response does
not exist yet while preprocessing runs, so it is captured at the start of the
**next user turn**, when it appears in chat history.

This means the last assistant response can be lost if the chat is cleared or
deleted before another user message is sent. This is the main known lifecycle
limitation; LM Studio does not currently give this plugin a post-response hook.

## Memory modes

| Mode | Capture | Automatic recall |
|---|---|---|
| **Balanced** (default) | Yes, when `autoCapture` is on | On first-turn/reset, stale gaps, continuity or strong relevance, and configured checkpoints; respects cooldown. |
| **Manual** | Yes, when `autoCapture` is on | Only for explicit `@memory` or `@sync`. |
| **Eager** | Yes, when `autoCapture` is on | Every ordinary turn as often as the configured cooldown permits. |
| **Off** | No | No preprocessing, capture, triggers, recall, or memory tools. |
| **Legacy** | No v3 journal capture | Restores v2 trigger expansion and always exposes all 17 legacy tools. Intended for compatibility and rollback. |

`autoCapture: false` disables routine journaling in Balanced, Manual, and Eager
modes. `@sync` still performs a forced capture in those modes.

## Explicit commands

In Balanced, Manual, and Eager modes, the configured commands must occur as
standalone tokens. They are removed before the model sees the user's text. If
both are present, sync wins. Legacy mode intentionally retains v2's substring
replacement behavior instead.

### `@memory` — broad bootstrap

Forces broad automatic recall from the existing structured memory, hot journal,
and relevant archive chunks. It does not ask the model to call
`memory_session_brief`.

Use it after switching models, after a reset, or whenever you want an immediate
continuity refresh.

### `@sync` — capture and index repair

Captures all visible user/assistant history plus the current user message,
rebuilds the archive index from the lossless chunk files, and performs broad
repair-depth recall. The operation is content-addressed and idempotent; it does
not ask the model to infer and back-fill a series of tool calls.

Use it if capture was previously disabled, an index may be stale, or you want a
full visible-history reconciliation.

## Cascading memory

LIT Memory Keeper converts its sources into four retrieval tiers:

| Tier | Typical contents | Role |
|---|---|---|
| **Working** | Current session frame and newest active turns | Immediate continuity |
| **Semantic** | Characters, stable facts, open/resolved threads | Durable structured knowledge |
| **Episodic** | Older active turns, minor/major events, archive summaries and expanded turns | Searchable history |
| **Core** | Pivotal legacy events | Highest-salience continuity |

The hot journal is intentionally bounded. When it exceeds
`activeJournalTurns`, its oldest records move into content-addressed episode
chunks. Those chunks retain the original user and assistant text; creating a
chunk does not summarize away or discard the raw records.

Retrieval cascades from cheap metadata to detail:

```text
current query
  -> rank working/semantic/core items and archive metadata
  -> select a small number of matching episode IDs
  -> open only those lossless chunks
  -> rank their raw turns
  -> pack a bounded context block
```

Before an ordinary block is packed, records emitted on the same visible branch
within the previous 24 user turns are removed from its candidate set. This
makes the cascade advance to useful new context instead of repeatedly appending
the same highest-ranked fact, while allowing a long-running chat to refresh an
unchanged record after the older block may have left the active model context.

The complete lightweight archive-metadata index remains searchable; raw chunk
bodies are still opened lazily. Legacy candidate counts, expanded chunks,
per-item size, and final prompt size have defensive limits. Corruption in one
legacy sibling is reported without silently erasing valid candidates from the
other files.

## Storage layout

Each chat can use its own workspace. v3 adds `.lit-memory-keeper/` alongside the
existing v2 files:

```text
G:/LLM/MyStory/
|-- session.json
|-- threads.json
|-- facts.json
|-- events.jsonl
|-- characters/
|   |-- alice.json
|   `-- bob.json
`-- .lit-memory-keeper/
    |-- state.json
    |-- recall/
    |   |-- <conversation-root-hash>.json
    |   `-- <conversation-root-hash>.json
    |-- journal/
    |   `-- active.jsonl
    |-- chunks/
    |   |-- index.json
    |   |-- episode_<content-hash>.json
    |   `-- episode_<content-hash>.json
    `-- legacy-events-archive.jsonl   # created only by legacy event compaction
```

`state.json` tracks journal watermarks and branch heads. Files under `recall/`
hold bounded per-branch cadence/cooldown and recent-emission state and are
updated atomically.
`active.jsonl` is the bounded hot journal. Each episode file contains lossless
raw records, while `chunks/index.json` contains compact searchable metadata and
bounded previews for every episode.

The root v2 files remain useful structured controls and are read alongside the
journal:

- `session.json` — scene, location, participants, and mood
- `characters/<slug>.json` — persona, voice, optional `voice_samples`, `boundaries`, `relationships`, current state, and notes
- `threads.json` — open and resolved arcs
- `facts.json` — stable key/value facts
- `events.jsonl` — manually curated events with importance tags

## Configuration

Open a chat, open the **Integrations** sidebar, and select
`local/lit-memory-keeper`.

### Per-chat fields

| Field | Default | Meaning |
|---|---:|---|
| **Workspace path (this chat)** | blank | Absolute workspace folder. Wins over the global fallback and is created when first used. |
| **Auto-inject workspace marker** | `false` | Prefixes every processed message with the absolute workspace path. Usually unnecessary; leave off unless the model specifically needs it. |
| **Automatic memory mode** | `balanced` | `balanced`, `manual`, `eager`, `off`, or `legacy`. |
| **Automatically capture turns** | `true` | Journals visible user/assistant messages without model tool calls. |
| **Expose legacy memory tools** | `false` | Offers all 17 granular `memory_*` tools to the model. Enable only for model-driven manual pinning, correction, or inspection. Legacy mode always exposes them. |
| **Recall context budget** | `4000` characters | Hard maximum for one routine mid-chat memory context block. Range: 1,000–20,000. |
| **Bootstrap/reset context budget** | `8000` characters | Hard maximum used on first-turn, chat-reset, `@memory`, and `@sync` recalls so verbatim handoff turns and voice anchors fit alongside facts and characters. Range: 2,000–24,000. |
| **Reset handoff turns** | `6` turns | Recent raw user/assistant turns preserved verbatim in strict chronological order on chat reset, `@memory`, or `@sync` to prevent voice drift (`0` disables). Range: 0–12. |
| **Focused recall threshold** | `0.42` | Relevance required for Balanced focused recall. Lower values recall more often. Range: 0.10–0.95. |
| **Recall cooldown** | `3` turns | Suppresses repeated automatic recall. Explicit commands and resets bypass it. |
| **Recall checkpoint cadence** | `8` turns | Focused refresh after this many turns without recall. `0` disables cadence refreshes. |
| **Hot journal size** | `48` turns | Raw records kept hot before older records roll into lossless episode chunks. Range: 12–200. |
| **Briefing trigger word** | `@memory` | Standalone command for broad recall. |
| **Sync trigger word** | `@sync` | Standalone command for forced capture, index repair, and broad recall. |

### Global field

| Field | Default | Meaning |
|---|---:|---|
| **Default workspace** | blank | Fallback when a chat has no per-chat workspace. |

The per-chat workspace always wins. If neither path is set, normal turns pass
through without memory. An explicit command returns a concise setup status in
the injected context instead of guessing a path.

## No system prompt required

Do **not** reuse the old v2 recommendation that told the model to call a memory
tool on its first reply and log every discrete change. That prompt is exactly
what caused some models to ignore memory entirely and others to call memory
tools on every response.

Balanced, Manual, and Eager modes perform capture and retrieval in the plugin.
The model receives selected memory data when recall fires; as noted above, LM
Studio retains that processed user turn in chat history.

## The 17 legacy tools

The existing tools remain implemented for backward compatibility and deliberate
manual control, but **normal v3 modes hide them by default**. This is an
important anti-tool-spam safeguard: a model cannot decide to call granular
memory tools on every reply when those tools are not in its tool list.

Enable **Expose legacy memory tools** only when you specifically want the model
to perform manual pinning, correction, inspection, or maintenance. Legacy mode
always exposes all 17 because its trigger instructions depend on them. None
takes a `workspace` argument; the plugin resolves it from configuration.

**Session**

- `memory_session_brief`
- `memory_session_set`

**Characters**

- `memory_character_upsert`
- `memory_character_get`
- `memory_character_list`
- `memory_character_delete`

**Events**

- `memory_event_log`
- `memory_event_recent`
- `memory_event_compact`

`memory_event_compact` trims the live v2 timeline but archives removed
non-pivotal entries under `.lit-memory-keeper/` first. A bounded tail of that
archive remains available to automatic episodic recall (and is deduplicated
against events still present in the live timeline).

**Threads**

- `memory_thread_add`
- `memory_thread_resolve`
- `memory_thread_list`

**Facts**

- `memory_fact_set`
- `memory_fact_get`
- `memory_fact_list`
- `memory_fact_delete`

**Workspace**

- `memory_workspace_info`

Useful examples include pinning a stable correction with `memory_fact_set`,
setting the current scene explicitly, resolving a thread, or inspecting stored
state. There is no reason to call these tools merely because an automatic
memory block appeared.

## Upgrading from v2 and rollback

There is no destructive migration. v3 reads `session.json`, `characters/`,
`threads.json`, `facts.json`, and `events.jsonl` in place, then creates its new
journal beneath `.lit-memory-keeper/`. Existing files are not renamed, rewritten,
or deleted by the upgrade.

For behavioral rollback, select **Legacy v2 behavior**. An older v2 plugin can
also continue reading the untouched root files, although it will not understand
the v3 journal. If you choose to remove `.lit-memory-keeper/`, back it up first:
that directory contains conversation turns captured only by v3.

## Install

Requirements:

- LM Studio with the `lms` CLI available on `PATH`
- Node.js 22.12+ within the versions supported by `package.json`, and npm

```bash
cd path/to/lit-memory-keeper
npm install
npm run verify
lms dev --install
```

On Windows PowerShell, an execution policy may block `npm.ps1`. Use the command
shim directly:

```powershell
npm.cmd install
npm.cmd run verify
lms dev --install
```

Restart LM Studio, or toggle the plugin off and on in the Integrations panel,
after installation. `local/lit-memory-keeper` should show the v3 preprocessor
settings. Seeing zero `memory_*` tools in a normal v3 mode is expected; enable
**Expose legacy memory tools** only if you need the optional manual controls.

### Important: do not add `"type": "module"`

`lms dev` bundles the TypeScript sources into a CommonJS
`.lmstudio/production.js` file using `require(...)`. Declaring
`"type": "module"` in `package.json` makes Node refuse to load that bundle. The
package intentionally omits it.

## Development and verification

```bash
npm run typecheck        # strict TypeScript check
npm test                 # Vitest suite
npm run verify           # typecheck + tests
lms dev                  # hot reload while editing src/
lms dev --install        # build and reinstall the plugin
```

On Windows, use `npm.cmd run typecheck`, `npm.cmd test`, and
`npm.cmd run verify` if PowerShell blocks the npm script shim.

## Privacy

- All plugin storage is local to the configured workspace.
- LIT Memory Keeper itself makes no network requests.
- With `autoCapture` enabled, raw user and assistant text is written to disk.
  Choose the workspace accordingly and protect or encrypt it as needed.
- Automatic recall sends only selected, bounded records to the currently
  running model. It does not inject the entire archive. LM Studio retains each
  processed user turn, including any bounded block emitted for that turn.
- The absolute workspace path is not injected unless
  **Auto-inject workspace marker** is enabled.

## Troubleshooting

**Nothing is captured or recalled**

- Confirm that a per-chat workspace or global default is configured.
- Confirm the mode is not **Off** or **Legacy**.
- Confirm `autoCapture` is enabled; try a standalone `@sync` to force capture
  and rebuild the chunk index.

**Memory is recalled too often**

- Use **Balanced**, raise the relevance threshold, increase the cooldown, or
  disable checkpoint cadence with `0`.

**Memory is not recalled often enough**

- Lower the relevance threshold, shorten the cooldown, use **Eager**, or send
  `@memory` explicitly.

**The integration shows no `memory_*` tools**

- This is the v3 default and prevents tool spam. Automatic capture and recall do
  not need tools. Enable **Expose legacy memory tools** for manual controls, or
  select **Legacy** mode for full v2 behavior.

**The plugin changed but LM Studio still behaves like the old version**

- Run `lms dev --install`, then restart LM Studio or toggle the integration off
  and on.

**A legacy JSON file is corrupt**

- Fix the file named in the debug diagnostic. Valid sibling files remain
  available. For a stale journal chunk index, use `@sync` to rebuild it from
  the lossless episode files.

**`npm` is blocked in PowerShell**

- Use `npm.cmd` as shown above.

## License

Copyright (c) 2026 Lunder IT (LIT). All rights reserved. LIT stands for Lunder IT.
See [LICENSE](LICENSE), [COPYRIGHT](COPYRIGHT), and [NOTICE.md](NOTICE.md).
This release uses the proprietary LIT Commercial Software License. Purchase or
written authorization is required. Third-party licenses remain separate.

## LIT branding and existing workspaces

The current package is `lit-memory-keeper`, displayed as **LIT Memory Keeper**.
Disable an older `local/memory-keeper` integration before enabling
`local/lit-memory-keeper` in the same chat. Keep the same workspace path.
Fresh workspaces use `.lit-memory-keeper/`; an existing `.memory-keeper/` folder
is reused in place. Legacy chat markers and journal hash namespaces remain
recognized so a name change cannot cause recursive capture or duplicate records.
