// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { existsSync } from "node:fs";
import { join } from "node:path";

export const LIT_MEMORY_DIRECTORY_NAME = ".lit-memory-keeper";
const LEGACY_MEMORY_DIRECTORY_NAME = ".memory-keeper";

/** Reuse existing workspaces without moving data or splitting their journal. */
export function memoryStorageRoot(workspace: string): string {
  const legacy = join(workspace, LEGACY_MEMORY_DIRECTORY_NAME);
  return existsSync(legacy) ? legacy : join(workspace, LIT_MEMORY_DIRECTORY_NAME);
}
