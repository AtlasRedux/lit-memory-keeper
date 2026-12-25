# LIT Memory Keeper: install and use

Copyright (c) 2026 Lunder IT (LIT). All rights reserved. LIT stands for Lunder IT.

LIT Memory Keeper is a native **LM Studio plugin**. It journals conversation turns
and recalls relevant records from a local workspace. LIT Power Tools is a separate
MCP server; either tool can be used on its own.

## Install

Requirements: LM Studio (launched at least once), its `lms` CLI, Node.js and npm.
Node 24 was used for verification; supported versions are in `package.json`.
Initial dependency installation requires internet access.

Extract the entire `lit-memory-keeper` folder. Open PowerShell **in that folder**:

```powershell
npm.cmd ci
npm.cmd run verify
lms dev --install
```

Or run `Install.cmd` in a terminal. It performs these steps and stops on errors.
On macOS/Linux, use `npm ci`, `npm run verify`, and `lms dev --install`.

If `lms` is unavailable, open a fresh terminal after installing LM Studio. On
Windows it normally lives at `$HOME\.lmstudio\bin\lms.exe`; you can invoke it by
that full path. `lms dev --help` lists your installed CLI's options. To
intentionally replace a previous installation, use `lms dev --install -y`.
Restart LM Studio or toggle the integration off and on after installation.

## Configure and use

1. Open a chat's **Integrations** panel and enable `local/lit-memory-keeper`.
2. Set **Workspace path (this chat)** to an absolute memory folder, for example
   `C:/LLMMemory/MyStory`. Keep it separate from the plugin source folder.
3. Leave **Automatic memory mode** on **Balanced**, **Automatically capture
   turns** on, and **Expose legacy memory tools** off. No system prompt is needed.
4. Chat normally. Try `The scout's code phrase is CINDER-47.`, let the assistant
   reply, then send `@memory What is the scout's code phrase?`.

| Command or mode | Effect |
| --- | --- |
| `@memory` | Force broad recall now. |
| `@sync` | Rebuild archive metadata, capture visible history, and recall. |
| Balanced | Capture normally; recall when continuity, relevance, or cadence warrants it. |
| Manual | Capture normally; recall only on explicit commands. |
| Eager | Recall as often as the cooldown allows. |
| Off | Disable capture, recall, triggers, and all memory tools. |
| Legacy | Older trigger behavior with 17 model-operated memory tools. |

Commands must be standalone tokens. Commands inside code or URLs are preserved.
Defaults: 4,000-character recall budget, 3-turn cooldown, 8-turn checkpoint, and
48 hot journal records. See [README.md](README.md) for the full reference.

## Backup and troubleshooting

- Give unrelated chats different workspaces. Chats sharing a workspace can
  recall each other's stored material. Use one LM Studio/plugin process per
  workspace: mutation queues coordinate calls within a process only.
- Back up the **whole memory workspace**, including hidden `.lit-memory-keeper/`.
  It contains raw journal records and archived conversation chunks.
- The latest assistant reply is captured when the **next user turn** begins.
  Send another turn before clearing a chat if you want that reply captured.
- LM Studio retains recalled blocks in stored chat history. Each new block is
  bounded, but LIT Memory Keeper cannot remove blocks from older saved messages.
- Nothing captured: check workspace, mode, and auto-capture; try `@sync`.
  Zero `memory_*` tools in Balanced mode is expected.
- `@sync` repairs archive metadata. Lost or corrupt raw text requires a backup
  or repair of the named file; it cannot be recreated from the index.
- Use `npm.cmd` if PowerShell blocks `npm.ps1`.
- **Do not add `"type": "module"`**: LM Studio's plugin bundle uses CommonJS.

Disable/remove the integration in LM Studio to stop using it. Your separately
configured memory workspace remains on disk. Use requires a valid purchase or
written authorization. Do not share the software or its source; see [LICENSE](LICENSE).

## Upgrading an earlier installation

LIT means **Lunder IT**. The package and LM Studio integration are now named
`lit-memory-keeper` and `local/lit-memory-keeper`. Install the renamed plugin,
disable the earlier `local/memory-keeper` integration, and enable
`local/lit-memory-keeper` with the same absolute workspace path. Enable one of
these integrations per chat so the same turn is processed once.

New workspaces use `.lit-memory-keeper/`. If the selected workspace already has
the earlier `.memory-keeper/` directory, LIT Memory Keeper continues using it
without moving or duplicating records. Back up the whole workspace. Old saved
chat markers and content-addressed record IDs remain compatible.
