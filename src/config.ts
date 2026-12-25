// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { createConfigSchematics } from "@lmstudio/sdk";

/**
 * Per-chat configuration. Each chat can have its own workspace — the field
 * shows up in LM Studio's Integrations sidebar next to this plugin, so
 * swapping chats never requires editing mcp.json / any file on disk.
 */
export const configSchematics = createConfigSchematics()
  .field(
    "workspace",
    "string",
    {
      displayName: "Workspace path (this chat)",
      hint:
        "Absolute folder path for this chat's memory " +
        "(e.g. C:/LLMMemory/MyStory). Leave blank to fall back to the " +
        "global default workspace. The folder is created if missing.",
    },
    "",
  )
  .field(
    "autoInjectWorkspace",
    "boolean",
    {
      displayName: "Auto-inject workspace marker",
      hint:
        "Prefix every user message with a short [lit-memory-keeper workspace: …] " +
        "line so the model consistently sees which workspace is active.",
    },
    false,
  )
  .field(
    "memoryMode",
    "select",
    {
      displayName: "Automatic memory mode",
      hint:
        "Balanced captures every turn but recalls only when continuity, relevance, " +
        "or cadence signals warrant it. Manual recalls only for explicit triggers. " +
        "Eager recalls on every turn allowed by the cooldown. Legacy restores the " +
        "v2 prompt-instruction behavior.",
      options: [
        { value: "balanced", displayName: "Balanced (recommended)" },
        { value: "manual", displayName: "Manual recall only" },
        { value: "eager", displayName: "Eager recall" },
        { value: "off", displayName: "Off" },
        { value: "legacy", displayName: "Legacy v2 behavior" },
      ],
    },
    "balanced",
  )
  .field(
    "autoCapture",
    "boolean",
    {
      displayName: "Automatically capture turns",
      hint:
        "Silently journal user and assistant messages in the workspace. This is " +
        "deterministic and does not ask the model to call a tool.",
    },
    true,
  )
  .field(
    "exposeLegacyTools",
    "boolean",
    {
      displayName: "Expose legacy memory tools",
      hint:
        "Offer the 17 granular memory_* tools to the model for manual pinning, " +
        "correction, and inspection. Off by default because v3 automatic memory " +
        "does not need tool calls. Legacy mode always exposes them.",
    },
    false,
  )
  .field(
    "recallBudgetChars",
    "numeric",
    {
      displayName: "Recall context budget",
      hint:
        "Hard character limit for one routine mid-chat memory block. " +
        "LM Studio saves processed user turns, so smaller values reduce retained context.",
      int: true,
      min: 1000,
      max: 20000,
      slider: { min: 1000, max: 12000, step: 500 },
    },
    4000,
  )
  .field(
    "bootstrapBudgetChars",
    "numeric",
    {
      displayName: "Bootstrap/reset context budget",
      hint:
        "Character limit used on first-turn, chat-reset, @memory, and @sync recalls " +
        "so verbatim handoff turns and voice anchors fit alongside facts and characters.",
      int: true,
      min: 2000,
      max: 24000,
      slider: { min: 2000, max: 16000, step: 1000 },
    },
    8000,
  )
  .field(
    "handoffTurns",
    "numeric",
    {
      displayName: "Reset handoff turns",
      hint:
        "Number of recent raw user/assistant turns preserved verbatim in chronological " +
        "order on chat reset, @memory, or @sync to prevent voice drift. Set to 0 to disable.",
      int: true,
      min: 0,
      max: 12,
      slider: { min: 0, max: 12, step: 1 },
    },
    6,
  )
  .field(
    "recallThreshold",
    "numeric",
    {
      displayName: "Focused recall threshold",
      hint:
        "How strong a relevance match must be before balanced mode retrieves memory. " +
        "Lower values recall more often.",
      min: 0.1,
      max: 0.95,
      slider: { min: 0.1, max: 0.95, step: 0.05 },
    },
    0.42,
  )
  .field(
    "recallCooldownTurns",
    "numeric",
    {
      displayName: "Recall cooldown (turns)",
      hint:
        "Suppress repeated automatic recall for this many user turns. Explicit triggers " +
        "and continuity resets bypass the cooldown.",
      int: true,
      min: 0,
      max: 20,
      slider: { min: 0, max: 20, step: 1 },
    },
    3,
  )
  .field(
    "checkpointTurns",
    "numeric",
    {
      displayName: "Recall checkpoint cadence",
      hint:
        "Balanced mode performs a focused continuity refresh after this many user " +
        "turns without recall. Set to 0 to disable cadence-based refreshes.",
      int: true,
      min: 0,
      max: 50,
      slider: { min: 0, max: 50, step: 1 },
    },
    8,
  )
  .field(
    "activeJournalTurns",
    "numeric",
    {
      displayName: "Hot journal size",
      hint:
        "Number of raw conversation turns kept in the hot journal. Older turns roll " +
        "into lossless searchable archive chunks.",
      int: true,
      min: 12,
      max: 200,
      slider: { min: 12, max: 120, step: 4 },
    },
    48,
  )
  .field(
    "triggerWord",
    "string",
    {
      displayName: "Briefing trigger word",
      hint:
        "A standalone occurrence forces a broad automatic recall. The command is " +
        "removed before the model sees the message. Default: @memory",
    },
    "@memory",
  )
  .field(
    "syncTriggerWord",
    "string",
    {
      displayName: "Sync trigger word",
      hint:
        "A standalone occurrence forces journal repair plus broad recall. It is " +
        "idempotent and no longer asks the model to back-fill tools. Default: @sync",
    },
    "@sync",
  )
  .build();

/**
 * Global configuration — shared across all chats. Used as a fallback when a
 * chat has no per-chat workspace set.
 */
export const globalConfigSchematics = createConfigSchematics()
  .field(
    "defaultWorkspace",
    "string",
    {
      displayName: "Default workspace",
      hint:
        "Fallback absolute path used when a chat doesn't set its own workspace. " +
        "Leave blank to require per-chat configuration.",
    },
    "",
  )
  .build();
