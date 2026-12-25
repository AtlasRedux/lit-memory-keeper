// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { type PluginContext } from "@lmstudio/sdk";
import { configSchematics, globalConfigSchematics } from "./config.js";
import { toolsProvider } from "./tools.js";
import { preprocess } from "./preprocessor.js";

/**
 * LIT Memory Keeper v3 LM Studio plugin entry point.
 *
 * Registers:
 *   - per-chat and global config schematics (workspace path lives here — no
 *     more editing mcp.json / env vars when swapping chats)
 *   - the prompt preprocessor (deterministic turn capture, adaptive cascading
 *     recall, explicit repair, and optional workspace marker injection)
 *   - the tools provider (17 backward-compatible manual pin/correction and
 *     inspection tools; automatic memory does not depend on model tool use)
 */
export async function main(context: PluginContext) {
  context.withConfigSchematics(configSchematics);
  context.withGlobalConfigSchematics(globalConfigSchematics);
  context.withPromptPreprocessor(preprocess);
  context.withToolsProvider(toolsProvider);
}
