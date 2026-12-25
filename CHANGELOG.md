# 3.1.1 — 2026-12-25

Copyright (c) 2026 Lunder IT (LIT). All rights reserved.

- Fixed thinking/reasoning blocks leaking into the journal and recalled context
  blocks: assistant messages now strip LM Studio 0.4+ synthetic reasoning markers
  (`__LM_STUDIO_INTERNAL_..._REASONING_END_...__`), Gemma 4 thought channels
  (`<|channel>thought...<channel|>`), and XML `<think>`/`<thought>`/`<reasoning>`
  tags on capture, recall, handoff, and voice-anchor extraction (including
  retroactive cleanup when reading older stored journal records).
- Fixed automatic mid-chat recalls re-injecting turns that are still right above
  in the active visible chat window: automatic recalls now suppress recent
  visible turns up to 40 messages / 48,000 characters (while explicit `@memory`
  and `@sync` keep the short 6-message window and chat resets still pull full
  prior history).
- Added regression tests covering all reasoning-stripping formats, retroactive
  read cleanup, and active visible-window suppression; 88 tests now pass.

# 3.1.0 — 2026-12-25

Copyright (c) 2026 Lunder IT (LIT). All rights reserved.

- Added chronological verbatim handoff tail (`<recent_transcript>`) on chat resets,
  first-turn bootstraps, `@memory`, and `@sync` recalls, preserving raw paragraph
  breaks and dialogue formatting instead of flattening or reordering recent turns.
- Added deterministic voice-anchor extraction (`<voice_anchors>`) that pulls short
  verbatim dialogue lines from prior assistant turns (excluding turns already in
  the handoff tail) so character voice stays consistent across chat resets without
  extra LLM calls.
- Added configurable `handoffTurns` (default 6) and `bootstrapBudgetChars` (default
  8,000) per-chat settings, while keeping routine mid-chat recalls bounded by
  `recallBudgetChars` (default 4,000).
- Deduplicated handoff turns out of `<records>` and registered them in branch recall
  suppression so follow-up turns do not immediately repeat them.
- Extended character cards (`characters/<slug>.json`, `memory_character_upsert`, and
  `memory_session_brief`) with optional backwards-compatible `voice_samples`,
  `boundaries`, and `relationships` fields.
- Added unit tests for handoff ordering, voice anchors, delimiter-injection safety,
  deduplication, and extended character fields.

# 3.0.2 — 2026-10-17

Copyright (c) 2026 Lunder IT (LIT). All rights reserved.

- Rebranded as LIT Memory Keeper by Lunder IT; package/integration identity is `lit-memory-keeper`.
- Added copyright notices throughout project files and adopted the LIT Commercial Software License.
- New stores use `.lit-memory-keeper`; existing legacy stores, markers, and record IDs remain compatible.
- Added five upgrade/branding regression tests; 80 tests now pass.

# 3.0.1 — 2026-10-17

Copyright (c) 2026 Lunder IT (LIT). All rights reserved. LIT stands for Lunder IT.

- Fixed facts named `__proto__`, `constructor`, and `toString`. Reads/deletes now
  check stored keys rather than inherited object properties.
- Avoided Windows device filenames for character records, preserving ordinary
  character filenames and non-Windows access to legacy records.
- Off mode now hides all memory tools even when legacy-tool exposure was enabled.
- Updated the test toolchain and vulnerable transitive dependencies.
- Replaced personal installation paths with portable instructions and added a
  Windows installer wrapper. The current release uses the LIT Commercial Software License.
- All 75 tests and strict TypeScript checking pass.

Assistant capture still happens at the next user turn. LM Studio retains
preprocessor output in chat history. Workspace mutation queues coordinate
within one plugin process, not across separate LM Studio instances.
