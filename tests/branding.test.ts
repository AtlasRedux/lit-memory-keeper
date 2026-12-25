// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { afterEach, expect, it } from "vitest";
import { Chat, ChatMessage } from "@lmstudio/sdk";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { memoryStorageRoot } from "../src/branding.js";
import { loadLegacyContextCandidates } from "../src/context.js";
import { preprocess } from "../src/preprocessor.js";
import {
  createJournalRecordId, getJournalPaths, ingestConversation,
  stripLITMemoryKeeperInjectedContext,
} from "../src/journal.js";

const directories: string[] = [];
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "lit-memory-keeper-upgrade-"));
  directories.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it("uses LIT identities and storage for a fresh workspace", async () => {
  const root = await workspace();
  expect(getJournalPaths(root).root).toBe(join(root, ".lit-memory-keeper"));
  const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  expect(manifest.name).toBe("lit-memory-keeper");
  expect(pkg.name).toBe(manifest.name);
  expect(pkg.displayName).toBe("LIT Memory Keeper");
  expect(pkg.author).toBe("Lunder IT (LIT)");
});

it("reuses an existing legacy store and preserves old record identities", async () => {
  const root = await workspace();
  const legacy = join(root, ".memory-keeper");
  await mkdir(legacy);
  const id = "msg_e9e78b28724d467bfcd32c6e552dca2dafc4ff19467e356c42151c72778ab3fc";
  expect(createJournalRecordId(null, "user", "Existing journal turn")).toBe(id);
  const first = await ingestConversation(root, [], "Existing journal turn");
  expect(first.snapshot.paths.root).toBe(legacy);
  const retry = await ingestConversation(root, [], "Existing journal turn");
  expect(retry.addedRecordIds).toEqual([]);
  expect(retry.snapshot.activeRecords.map(record => record.id)).toEqual([id]);
  expect(memoryStorageRoot(root)).toBe(legacy);
  await expect(stat(join(root, ".lit-memory-keeper"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("strips old and LIT context markers before storing chat history", () => {
  for (const brand of ["memory-keeper", "lit-memory-keeper"]) {
    const decorated = `<!-- ${brand}:context:start -->\nprivate recalled text\n<!-- ${brand}:context:end -->\n[${brand} workspace: C:/private]\nActual user text`;
    expect(stripLITMemoryKeeperInjectedContext(decorated)).toBe("Actual user text");
    expect(stripLITMemoryKeeperInjectedContext(`[${brand} context]hidden[/${brand} context]\nActual user text`)).toBe("Actual user text");
  }
});

it("continues retrieving compacted events from an existing legacy folder", async () => {
  const root = await workspace();
  const legacy = join(root, ".memory-keeper");
  await mkdir(legacy);
  await writeFile(join(legacy, "legacy-events-archive.jsonl"), JSON.stringify({
    timestamp: "2026-10-01T00:00:00Z", importance: "major", content: "Existing archive remains available.",
  }) + "\n");
  const loaded = await loadLegacyContextCandidates(root);
  expect(loaded.items.some(item => item.text.includes("Existing archive remains available."))).toBe(true);
});

it("writes recall state in the old store while emitting only LIT branding", async () => {
  const root = await workspace();
  const legacy = join(root, ".memory-keeper");
  await mkdir(legacy);
  await writeFile(join(root, "facts.json"), '{"code":"CINDER-47"}');
  const config: Record<string, unknown> = { workspace: root, memoryMode: "balanced" };
  const controller = {
    getPluginConfig: () => ({ get: (key: string) => config[key] }),
    getGlobalPluginConfig: () => ({ get: () => "" }),
    pullHistory: async () => Chat.empty(), debug: () => {},
  };
  const output = await preprocess(controller as never, ChatMessage.create("user", "@memory What is the code?"));
  expect(output.getText()).toContain("<!-- lit-memory-keeper:context:start -->");
  expect(output.getText()).toContain("LIT Memory Keeper");
  expect(output.getText()).toContain("CINDER-47");
  expect(await readdir(join(legacy, "recall"))).toHaveLength(1);
  await expect(stat(join(root, ".lit-memory-keeper"))).rejects.toMatchObject({ code: "ENOENT" });
});
