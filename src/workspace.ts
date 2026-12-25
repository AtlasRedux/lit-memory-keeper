// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { configSchematics, globalConfigSchematics } from "./config.js";
import { isAbsolute, resolve } from "path";

/**
 * Any controller exposing getPluginConfig + getGlobalPluginConfig — covers
 * ToolsProviderController, PromptPreprocessorController, etc.
 */
export interface ConfigReadableController {
  getPluginConfig(schematics: any): { get(key: string): any };
  getGlobalPluginConfig(schematics: any): { get(key: string): any };
}

function absoluteWorkspace(value: string, source: string): string {
  if (!isAbsolute(value)) {
    throw new Error(`${source} must be an absolute path; received a relative path.`);
  }
  return resolve(value);
}

/**
 * Resolve the effective workspace path from plugin config.
 *
 * Priority: per-chat `workspace` field > global `defaultWorkspace` field.
 * Throws if neither is set, which surfaces as an error message to the model.
 */
export function resolveWorkspace(ctl: ConfigReadableController): string {
  const chatWs = String(
    ctl.getPluginConfig(configSchematics).get("workspace") || "",
  ).trim();
  if (chatWs) return absoluteWorkspace(chatWs, "Workspace path (this chat)");

  const globalWs = String(
    ctl.getGlobalPluginConfig(globalConfigSchematics).get("defaultWorkspace") || "",
  ).trim();
  if (globalWs) return absoluteWorkspace(globalWs, "Default workspace");

  throw new Error(
    "No workspace configured. Set the 'Workspace path (this chat)' field in the " +
    "lit-memory-keeper plugin's per-chat config, or set 'Default workspace' globally.",
  );
}
