// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { afterEach, describe, expect, it } from "vitest";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_BRANCH_HEADS,
  LIT_MEMORY_KEEPER_CONTEXT_END_MARKER,
  LIT_MEMORY_KEEPER_CONTEXT_START_MARKER,
  createJournalRecordId,
  ingestConversation,
  loadArchiveChunk,
  loadJournalSnapshot,
  normalizeJournalText,
  rebuildIndex,
  stripLITMemoryKeeperInjectedContext,
  type JournalMessageInput,
} from "../src/journal.js";

const temporaryDirectories: string[] = [];

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lit-memory-keeper-journal-"));
  temporaryDirectories.push(root);
  return root;
}

function message(role: "user" | "assistant", text: string): JournalMessageInput {
  return { role, text };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("content-addressed conversation journal", () => {
  it("derives deterministic IDs and makes full-history retries idempotent", async () => {
    const root = await workspace();
    const normalized = normalizeJournalText("Hello\r\nworld  \n");
    expect(createJournalRecordId(null, "user", normalized)).toBe(
      createJournalRecordId(null, "user", normalized),
    );

    const request = {
      workspace: root,
      history: [message("user", "Hello"), message("assistant", "Hi there")],
      currentUser: "Continue",
    };
    const first = await ingestConversation(request);
    const retry = await ingestConversation(request);

    expect(first.addedRecordIds).toHaveLength(3);
    expect(retry.addedRecordIds).toEqual([]);
    expect(retry.snapshot.activeRecords).toHaveLength(3);
    expect(new Set(retry.snapshot.activeRecords.map((record) => record.id)).size).toBe(3);
    expect(retry.headId).toBe(first.headId);
  });

  it("strips canonical injected context and legacy workspace markers before hashing", async () => {
    const root = await workspace();
    const decorated = [
      LIT_MEMORY_KEEPER_CONTEXT_START_MARKER,
      "secret retrieved context",
      LIT_MEMORY_KEEPER_CONTEXT_END_MARKER,
      "[lit-memory-keeper workspace: C:/private/story]",
      "",
      "Actual user text\r\nsecond line  ",
    ].join("\n");

    expect(stripLITMemoryKeeperInjectedContext(decorated)).not.toContain("secret");
    expect(stripLITMemoryKeeperInjectedContext(decorated)).not.toContain("C:/private");
    expect(normalizeJournalText(decorated)).toBe("Actual user text\nsecond line");
    expect(createJournalRecordId(null, "user", normalizeJournalText(decorated))).toBe(
      createJournalRecordId(null, "user", "Actual user text\nsecond line"),
    );

    const result = await ingestConversation(root, [], decorated);
    expect(result.snapshot.activeRecords[0].text).toBe(
      "Actual user text\r\nsecond line  ",
    );
    expect(result.snapshot.activeRecords[0].normalizedText).toBe(
      "Actual user text\nsecond line",
    );
  });

  it("preserves divergent branches with distinct parent-derived heads", async () => {
    const root = await workspace();
    const base = [
      message("user", "Choose a route"),
      message("assistant", "The road forks."),
    ];

    const left = await ingestConversation(root, base, "Take the left road");
    const right = await ingestConversation(root, base, "Take the right road");
    const snapshot = await loadJournalSnapshot(root);

    expect(snapshot.activeRecords).toHaveLength(4);
    const baseHead = snapshot.activeRecords.find(
      (record) => record.text === "The road forks.",
    );
    const leftHead = snapshot.activeRecords.find(
      (record) => record.text === "Take the left road",
    );
    const rightHead = snapshot.activeRecords.find(
      (record) => record.text === "Take the right road",
    );
    expect(leftHead?.parentId).toBe(baseHead?.id);
    expect(rightHead?.parentId).toBe(baseHead?.id);
    expect(leftHead?.id).not.toBe(rightHead?.id);
    expect(snapshot.state.branchHeads).toEqual(
      expect.arrayContaining([left.headId, right.headId]),
    );
  });

  it("captures consecutive identical user messages as separate DAG nodes", async () => {
    const root = await workspace();
    await ingestConversation(root, [], "Again");
    const second = await ingestConversation(
      root,
      [message("user", "Again")],
      "Again",
    );

    expect(second.addedRecordIds).toHaveLength(1);
    expect(second.snapshot.activeRecords).toHaveLength(2);
    const [firstRecord, secondRecord] = second.snapshot.activeRecords;
    expect(firstRecord.normalizedText).toBe(secondRecord.normalizedText);
    expect(secondRecord.parentId).toBe(firstRecord.id);
    expect(secondRecord.id).not.toBe(firstRecord.id);
  });

  it("archives complete raw episodes and loads chunks only by episode ID", async () => {
    const root = await workspace();
    const result = await ingestConversation({
      workspace: root,
      history: [
        message("user", "raw first line\nraw second line  "),
        message("assistant", "answer one"),
        message("user", "question two"),
        message("assistant", "answer two"),
      ],
      currentUser: "question three",
      activeLimit: 3,
      episodeSize: 2,
    });

    expect(result.archivedEpisodeIds).toHaveLength(1);
    expect(result.snapshot.activeRecords.map((record) => record.text)).toEqual([
      "question two",
      "answer two",
      "question three",
    ]);
    const episodeId = result.archivedEpisodeIds[0];
    const chunk = await loadArchiveChunk(root, episodeId);
    expect(chunk?.records.map((record) => record.text)).toEqual([
      "raw first line\nraw second line  ",
      "answer one",
    ]);
    expect(result.snapshot.archiveIndex.chunks[0]).toMatchObject({
      episodeId,
      recordCount: 2,
    });
    expect(result.snapshot.archiveIndex.chunks[0].preview).toContain("raw first line");
    expect(result.snapshot.archiveIndex.chunks[0].keywords).toContain("raw");

    expect(() => loadArchiveChunk(root, chunk!.records[0].id)).toThrow(
      "Invalid archive episode ID",
    );
    await expect(
      loadArchiveChunk(root, `episode_${"0".repeat(64)}`),
    ).resolves.toBeNull();
  });

  it("rebuilds a damaged index and removes crash-overlap from active records", async () => {
    const root = await workspace();
    const ingested = await ingestConversation({
      workspace: root,
      history: [
        message("user", "one"),
        message("assistant", "two"),
        message("user", "three"),
        message("assistant", "four"),
      ],
      currentUser: "five",
      activeLimit: 3,
      episodeSize: 2,
    });
    const episodeId = ingested.archivedEpisodeIds[0];
    const chunk = await loadArchiveChunk(root, episodeId);
    expect(chunk).not.toBeNull();

    await appendFile(
      ingested.snapshot.paths.active,
      `${JSON.stringify(chunk!.records[0])}\n`,
      "utf8",
    );
    await writeFile(ingested.snapshot.paths.index, "{broken index", "utf8");

    const rebuilt = await rebuildIndex(root);
    expect(rebuilt.archiveIndex.chunks.map((entry) => entry.episodeId)).toEqual([
      episodeId,
    ]);
    expect(rebuilt.activeRecords.map((record) => record.id)).not.toContain(
      chunk!.records[0].id,
    );
    expect(rebuilt.state).toMatchObject({
      activeRecords: 3,
      archivedRecords: 2,
      archivedChunks: 1,
      totalRecords: 5,
    });
    await expect(loadJournalSnapshot(root)).resolves.toMatchObject({
      state: { totalRecords: 5 },
    });
  });

  it("refuses ordinary capture when a valid index is behind archived state", async () => {
    const root = await workspace();
    const seeded = await ingestConversation({
      workspace: root,
      history: [
        message("user", "one"),
        message("assistant", "two"),
        message("user", "three"),
        message("assistant", "four"),
        message("user", "five"),
      ],
      activeLimit: 3,
      episodeSize: 2,
    });
    expect(seeded.snapshot.archiveIndex.chunks).toHaveLength(1);
    await writeFile(
      seeded.snapshot.paths.index,
      JSON.stringify({ ...seeded.snapshot.archiveIndex, chunks: [] }),
      "utf8",
    );

    await expect(loadJournalSnapshot(root)).rejects.toThrow("behind the journal state");
    await expect(ingestConversation(root, [], "ordinary capture")).rejects.toThrow(
      "run @sync before capture",
    );

    const rebuilt = await rebuildIndex(root);
    expect(rebuilt.archiveIndex.chunks).toHaveLength(1);
    await expect(ingestConversation(root, [], "safe after repair")).resolves.toBeDefined();
  });

  it("refuses capture when a crash-orphan chunk is not present in state or index", async () => {
    const root = await workspace();
    const seeded = await ingestConversation({
      workspace: root,
      history: [
        message("user", "one"),
        message("assistant", "two"),
        message("user", "three"),
        message("assistant", "four"),
        message("user", "five"),
      ],
      activeLimit: 3,
      episodeSize: 2,
    });
    expect(seeded.snapshot.archiveIndex.chunks).toHaveLength(1);
    await writeFile(
      seeded.snapshot.paths.index,
      JSON.stringify({ ...seeded.snapshot.archiveIndex, chunks: [] }),
      "utf8",
    );
    await writeFile(
      seeded.snapshot.paths.state,
      JSON.stringify({
        ...seeded.snapshot.state,
        totalRecords: seeded.snapshot.activeRecords.length,
        activeRecords: seeded.snapshot.activeRecords.length,
        archivedRecords: 0,
        archivedChunks: 0,
      }),
      "utf8",
    );

    await expect(ingestConversation(root, [], "unsafe regrouping")).rejects.toThrow(
      "Unindexed archive chunk",
    );
    const rebuilt = await rebuildIndex(root);
    expect(rebuilt.archiveIndex.chunks).toHaveLength(1);
  });

  it("surfaces corrupt index and chunk data", async () => {
    const corruptIndexRoot = await workspace();
    const plain = await ingestConversation(corruptIndexRoot, [], "hello");
    await writeFile(plain.snapshot.paths.index, "{not json", "utf8");
    await expect(loadJournalSnapshot(corruptIndexRoot)).rejects.toThrow(
      "Corrupt JSON",
    );

    const corruptChunkRoot = await workspace();
    const archived = await ingestConversation({
      workspace: corruptChunkRoot,
      history: [
        message("user", "one"),
        message("assistant", "two"),
        message("user", "three"),
      ],
      currentUser: "four",
      activeLimit: 2,
      episodeSize: 2,
    });
    const episodeId = archived.archivedEpisodeIds[0];
    await writeFile(archived.snapshot.paths.chunk(episodeId), "{not json", "utf8");
    await expect(loadArchiveChunk(corruptChunkRoot, episodeId)).rejects.toThrow(
      "Corrupt JSON",
    );
    await expect(rebuildIndex(corruptChunkRoot)).rejects.toThrow("Corrupt JSON");
  });

  it("bounds retained divergent branch heads", async () => {
    const root = await workspace();
    const first = await ingestConversation(root, [], "initial");
    const state = JSON.parse(await readFile(first.snapshot.paths.state, "utf8"));
    state.branchHeads = Array.from(
      { length: MAX_BRANCH_HEADS + 10 },
      (_, index) => `old-head-${index}`,
    );
    await writeFile(first.snapshot.paths.state, JSON.stringify(state), "utf8");

    const next = await ingestConversation(root, [], "new branch");
    expect(next.snapshot.state.branchHeads).toHaveLength(MAX_BRANCH_HEADS);
    expect(next.snapshot.state.branchHeads.at(-1)).toBe(next.headId);
  });
});
