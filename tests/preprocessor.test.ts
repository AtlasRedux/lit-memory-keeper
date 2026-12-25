// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { afterEach, describe, expect, it, vi } from "vitest";
import { Chat, ChatMessage } from "@lmstudio/sdk";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preprocess } from "../src/preprocessor.js";
import {
  LIT_MEMORY_KEEPER_CONTEXT_END_MARKER,
  LIT_MEMORY_KEEPER_CONTEXT_START_MARKER,
  ingestConversation,
  loadJournalSnapshot,
} from "../src/journal.js";
import { readJson, writeJson } from "../src/fsutil.js";

const temporaryDirectories: string[] = [];

type ChatConfig = Record<string, unknown>;

interface Harness {
  root: string;
  config: ChatConfig;
  debug: ReturnType<typeof vi.fn>;
  run(message: string | ChatMessage): Promise<ChatMessage>;
  setHistory(history: Chat): void;
  setHistoryFailure(fail: boolean): void;
}

async function harness(overrides: ChatConfig = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "lit-memory-keeper-preprocessor-"));
  temporaryDirectories.push(root);
  const config: ChatConfig = {
    workspace: root,
    memoryMode: "balanced",
    autoCapture: true,
    autoInjectWorkspace: false,
    recallBudgetChars: 1_800,
    recallThreshold: 0.42,
    recallCooldownTurns: 3,
    checkpointTurns: 8,
    activeJournalTurns: 48,
    triggerWord: "@memory",
    syncTriggerWord: "@sync",
    ...overrides,
  };
  const globalConfig: ChatConfig = { defaultWorkspace: "" };
  let history = Chat.empty();
  let historyFailure = false;
  const debug = vi.fn();
  const controller = {
    getPluginConfig: () => ({ get: (key: string) => config[key] }),
    getGlobalPluginConfig: () => ({ get: (key: string) => globalConfig[key] }),
    pullHistory: async () => {
      if (historyFailure) throw new Error("simulated history failure");
      return Chat.from(history);
    },
    debug,
  };

  return {
    root,
    config,
    debug,
    run: (message) => preprocess(
      controller as never,
      typeof message === "string" ? ChatMessage.create("user", message) : message,
    ),
    setHistory(nextHistory) {
      history = Chat.from(nextHistory);
    },
    setHistoryFailure(fail) {
      historyFailure = fail;
    },
  };
}

async function seedFact(root: string, key: string, value: string): Promise<void> {
  await writeJson(join(root, "facts.json"), { [key]: value });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function recallBranchStates(root: string): Promise<Array<Record<string, unknown>>> {
  const directory = join(root, ".lit-memory-keeper", "recall");
  const files = await readdir(directory);
  const states: Array<Record<string, unknown>> = [];
  for (const file of files) {
    const envelope = await readJson<Record<string, unknown>>(join(directory, file), {});
    const branches = Array.isArray(envelope.branches) ? envelope.branches : [];
    for (const branch of branches) {
      if (!branch || typeof branch !== "object" || Array.isArray(branch)) continue;
      const state = (branch as Record<string, unknown>).state;
      if (state && typeof state === "object" && !Array.isArray(state)) {
        states.push(state as Record<string, unknown>);
      }
    }
  }
  return states;
}

function contextCount(text: string): number {
  return text.split(LIT_MEMORY_KEEPER_CONTEXT_START_MARKER).length - 1;
}

function injectedContext(text: string): string {
  const start = text.indexOf(LIT_MEMORY_KEEPER_CONTEXT_START_MARKER);
  const end = text.indexOf(LIT_MEMORY_KEEPER_CONTEXT_END_MARKER);
  if (start === -1 || end === -1) return "";
  return text.slice(start, end + LIT_MEMORY_KEEPER_CONTEXT_END_MARKER.length);
}

function expectNoToolCallInstruction(text: string): void {
  expect(text).not.toContain("memory_session_brief");
  expect(text).not.toMatch(/(?:call|invoke|use)\s+(?:the\s+)?memory_[*a-z_]+/iu);
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("balanced automatic recall", () => {
  it("captures a first-ever ordinary turn without injecting context", async () => {
    const h = await harness();
    const output = await h.run("A completely new conversation begins here.");

    expect(output.getText()).toBe("A completely new conversation begins here.");
    expect(contextCount(output.getText())).toBe(0);
    expectNoToolCallInstruction(output.getText());

    const snapshot = await loadJournalSnapshot(h.root);
    expect(snapshot.activeRecords).toHaveLength(1);
    expect(snapshot.activeRecords[0]).toMatchObject({
      role: "user",
      text: "A completely new conversation begins here.",
    });
  });

  it("bootstraps a new chat over prior workspace memory with one bounded actual block", async () => {
    const h = await harness({ recallBudgetChars: 1_000 });
    await seedFact(h.root, "harbor-code", "The harbor code is BLUE-LANTERN-47.");

    const output = await h.run("Start a fresh chat for me.");
    const text = output.getText();
    const block = injectedContext(text);

    expect(contextCount(text)).toBe(1);
    expect(block).toContain('depth="bootstrap"');
    expect(block).toContain("BLUE-LANTERN-47");
    expect(block.length).toBeLessThanOrEqual(1_000);
    expectNoToolCallInstruction(text);
  });

  it("performs focused recall for a continuity cue and exact entity/key match", async () => {
    const h = await harness({ recallCooldownTurns: 0, checkpointTurns: 0 });
    await seedFact(
      h.root,
      "alice-secret",
      "Alice promised to meet Rowan beneath the west clock tower.",
    );
    h.setHistory(Chat.from([
      { role: "user", content: "We were discussing travel." },
      { role: "assistant", content: "The road was quiet." },
    ]));

    const output = await h.run("Do you remember the alice-secret from earlier?");
    expect(output.getText()).toContain('depth="focused"');
    expect(output.getText()).toContain("west clock tower");
    expect(detectToolInstruction(output.getText())).toBe(false);
  });

  it("does not repeat a relevant recall during cooldown", async () => {
    const h = await harness({ recallCooldownTurns: 3 });
    await seedFact(h.root, "alice-secret", "Alice hid the compass in the observatory.");

    const first = await h.run("Open this workspace in a new chat.");
    expect(contextCount(first.getText())).toBe(1);

    h.setHistory(Chat.from([
      { role: "user", content: "Open this workspace in a new chat." },
      { role: "assistant", content: "Ready." },
    ]));
    const second = await h.run("Remind me about the alice-secret.");
    expect(contextCount(second.getText())).toBe(0);
    expectNoToolCallInstruction(second.getText());
  });

  it("does not re-inject recently persisted records after cooldown", async () => {
    const h = await harness({ recallCooldownTurns: 0, checkpointTurns: 0 });
    await writeJson(join(h.root, "facts.json"), {
      "alpha-secret": "Alpha's key is COPPER-17.",
    });
    const history: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: "This established chat has some history." },
      { role: "assistant", content: "History acknowledged." },
    ];
    h.setHistory(Chat.from(history));

    const alphaFirst = await h.run("What is the alpha-secret?");
    expect(contextCount(alphaFirst.getText())).toBe(1);
    expect(alphaFirst.getText()).toContain("COPPER-17");
    history.push(
      { role: "user", content: alphaFirst.getText() },
      { role: "assistant", content: "Alpha recalled." },
    );
    await writeJson(join(h.root, "facts.json"), {
      "alpha-secret": "Alpha's key is COPPER-17.",
      "beta-secret": "Beta's key is SILVER-29.",
    });
    h.setHistory(Chat.from(history));

    const beta = await h.run("What is the beta-secret?");
    expect(contextCount(beta.getText())).toBe(1);
    expect(beta.getText()).toContain("SILVER-29");
    history.push(
      { role: "user", content: beta.getText() },
      { role: "assistant", content: "Beta recalled." },
    );
    h.setHistory(Chat.from(history));

    const alphaAgain = await h.run("Please remind me of the alpha-secret again.");
    expect(injectedContext(alphaAgain.getText())).not.toContain("COPPER-17");
    const states = await recallBranchStates(h.root);
    expect(states.some((state) => (
      Array.isArray(state.recentEmissions)
        && state.recentEmissions.flatMap((emission) => (
          emission && typeof emission === "object" && !Array.isArray(emission)
            && Array.isArray((emission as Record<string, unknown>).includedIds)
            ? (emission as Record<string, unknown>).includedIds as unknown[]
            : []
        )).length >= 2
    ))).toBe(true);
  });

  it("recalls a corrected value even when its stable key was recently emitted", async () => {
    const h = await harness({ recallCooldownTurns: 0, checkpointTurns: 0 });
    await seedFact(h.root, "mutable-secret", "The mutable code is OLD-11.");
    const history: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: "This chat already has a root." },
      { role: "assistant", content: "Root acknowledged." },
    ];
    h.setHistory(Chat.from(history));

    const oldValue = await h.run("What is the mutable-secret?");
    expect(injectedContext(oldValue.getText())).toContain("OLD-11");
    history.push(
      { role: "user", content: oldValue.getText() },
      { role: "assistant", content: "The old value was seen." },
    );
    h.setHistory(Chat.from(history));
    await seedFact(h.root, "mutable-secret", "The mutable code is NEW-22.");

    const corrected = await h.run("What is the mutable-secret now?");
    expect(contextCount(corrected.getText())).toBe(1);
    expect(injectedContext(corrected.getText())).toContain("NEW-22");
  });

  it("refreshes an unchanged record after the bounded suppression horizon", async () => {
    const h = await harness({
      autoCapture: false,
      recallCooldownTurns: 0,
      checkpointTurns: 0,
    });
    await seedFact(h.root, "long-horizon-secret", "The horizon code is AMBER-73.");
    const history: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: "A long-running chat starts here." },
      { role: "assistant", content: "The long chat is ready." },
    ];
    h.setHistory(Chat.from(history));

    const first = await h.run("What is the long-horizon-secret?");
    expect(injectedContext(first.getText())).toContain("AMBER-73");
    history.push(
      { role: "user", content: first.getText() },
      { role: "assistant", content: "The horizon value was recalled." },
    );

    for (let index = 0; index < 23; index += 1) {
      h.setHistory(Chat.from(history));
      const filler = await h.run(`Unrelated filler message number ${index}.`);
      history.push(
        { role: "user", content: filler.getText() },
        { role: "assistant", content: `Filler response ${index}.` },
      );
    }

    h.setHistory(Chat.from(history));
    const refreshed = await h.run("Remind me of the long-horizon-secret now.");
    expect(contextCount(refreshed.getText())).toBe(1);
    expect(injectedContext(refreshed.getText())).toContain("AMBER-73");
  });

  it("retains only visible recall groups when a conversation is forked", async () => {
    const h = await harness({
      autoCapture: false,
      recallCooldownTurns: 0,
      checkpointTurns: 0,
    });
    await seedFact(h.root, "fork-alpha", "Fork alpha is COPPER-41.");
    const sharedHistory: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: "This is the shared root." },
      { role: "assistant", content: "Shared root acknowledged." },
    ];
    h.setHistory(Chat.from(sharedHistory));

    const alpha = await h.run("What is fork-alpha?");
    expect(injectedContext(alpha.getText())).toContain("COPPER-41");
    sharedHistory.push(
      { role: "user", content: alpha.getText() },
      { role: "assistant", content: "Alpha was recalled." },
    );
    await writeJson(join(h.root, "facts.json"), {
      "fork-alpha": "Fork alpha is COPPER-41.",
      "fork-beta": "Fork beta is SILVER-82.",
    });
    h.setHistory(Chat.from(sharedHistory));

    const beta = await h.run("What is fork-beta?");
    expect(injectedContext(beta.getText())).toContain("SILVER-82");

    // Regenerate from before beta. Alpha's saved block is still in this visible
    // prefix, while beta's is not, so only alpha must remain suppressed.
    h.setHistory(Chat.from(sharedHistory));
    const forked = await h.run("Please remind me what fork-alpha is.");
    expect(injectedContext(forked.getText())).not.toContain("COPPER-41");
  });

  it("migrates the last packed item ID from prerelease recall state", async () => {
    const h = await harness({
      autoCapture: false,
      recallCooldownTurns: 0,
      checkpointTurns: 0,
    });
    await seedFact(h.root, "migration-secret", "Migration value MIGRATION-55.");
    const history: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: "A migration test root." },
      { role: "assistant", content: "Migration root acknowledged." },
    ];
    h.setHistory(Chat.from(history));

    const first = await h.run("What is the migration-secret?");
    const packedLine = injectedContext(first.getText())
      .split("\n")
      .find((line) => line.startsWith("{") && line.includes("MIGRATION-55"));
    if (!packedLine) throw new Error("Expected a packed migration fact.");
    const oldPackedId = String((JSON.parse(packedLine) as { id: unknown }).id);

    const recallDirectory = join(h.root, ".lit-memory-keeper", "recall");
    const [stateFile] = await readdir(recallDirectory);
    const statePath = join(recallDirectory, stateFile);
    const envelope = await readJson<{
      branches: Array<{ state: Record<string, unknown> }>;
    }>(statePath, { branches: [] });
    const oldState = envelope.branches[0].state;
    oldState.version = 3;
    oldState.lastIncludedIds = [oldPackedId];
    delete oldState.recentEmissions;
    delete oldState.recentIncludedIds;
    await writeJson(statePath, envelope);

    history.push(
      { role: "user", content: first.getText() },
      { role: "assistant", content: "Migration value was recalled." },
    );
    h.setHistory(Chat.from(history));
    const afterUpgrade = await h.run("Please remind me of migration-secret.");

    expect(injectedContext(afterUpgrade.getText())).not.toContain("MIGRATION-55");
  });

  it("injects a continuity refresh at the configured periodic cadence", async () => {
    const h = await harness({ recallCooldownTurns: 0, checkpointTurns: 2 });
    await seedFact(h.root, "vault-color", "The old vault is painted violet.");
    h.setHistory(Chat.from([
      { role: "user", content: "Let us begin with unrelated small talk." },
      { role: "assistant", content: "Certainly." },
    ]));

    const first = await h.run("The weather is pleasant today.");
    expect(contextCount(first.getText())).toBe(0);

    h.setHistory(Chat.from([
      { role: "user", content: "Let us begin with unrelated small talk." },
      { role: "assistant", content: "Certainly." },
      { role: "user", content: "The weather is pleasant today." },
      { role: "assistant", content: "It is." },
    ]));
    const second = await h.run("We can keep chatting about clouds.");
    expect(contextCount(second.getText())).toBe(1);
    expect(second.getText()).toContain("vault is painted violet");
    expectNoToolCallInstruction(second.getText());
  });
});

function detectToolInstruction(text: string): boolean {
  return text.includes("memory_session_brief")
    || /(?:call|invoke|use)\s+(?:the\s+)?memory_[*a-z_]+/iu.test(text);
}

describe("mode and trigger behavior", () => {
  it("manual mode captures normally and recalls only for standalone @memory", async () => {
    const h = await harness({ memoryMode: "manual" });
    await seedFact(h.root, "tower-bell", "The tower bell rings at moonrise.");

    const ordinary = await h.run("Record this ordinary manual-mode turn.");
    expect(contextCount(ordinary.getText())).toBe(0);
    expect((await loadJournalSnapshot(h.root)).activeRecords).toHaveLength(1);

    h.setHistory(Chat.from([
      { role: "user", content: "Record this ordinary manual-mode turn." },
      { role: "assistant", content: "Understood." },
    ]));
    const recalled = await h.run("Now @memory please.");
    expect(contextCount(recalled.getText())).toBe(1);
    expect(recalled.getText()).toContain('depth="bootstrap"');
    expect(recalled.getText()).toContain("tower bell rings at moonrise");
    expect(recalled.getText()).not.toContain("@memory");
    expectNoToolCallInstruction(recalled.getText());
  });

  it("repairs a stale archive index for @sync and performs repair-depth recall", async () => {
    const h = await harness({ memoryMode: "manual", autoCapture: false, activeJournalTurns: 12 });
    const seedMessages = Array.from({ length: 16 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      text: `archive-memory-${index}: Rowan crossed checkpoint ${index}.`,
    }));
    await ingestConversation({
      workspace: h.root,
      history: seedMessages,
      activeLimit: 12,
      episodeSize: 4,
    });
    const seeded = await loadJournalSnapshot(h.root);
    const originalEpisodeId = seeded.archiveIndex.chunks[0].episodeId;
    await writeJson(seeded.paths.index, { ...seeded.archiveIndex, chunks: [] });

    const output = await h.run("Please @sync this workspace.");
    const repaired = await loadJournalSnapshot(h.root);

    expect(output.getText()).toContain('depth="repair"');
    expect(output.getText()).not.toContain("@sync");
    expect(contextCount(output.getText())).toBe(1);
    expect(repaired.archiveIndex.chunks.map((chunk) => chunk.episodeId)).toContain(
      originalEpisodeId,
    );
    expectNoToolCallInstruction(output.getText());
  });

  it("surfaces a partial @sync when archive repair fails but capture can continue", async () => {
    const h = await harness({ memoryMode: "manual", autoCapture: false });
    const seeded = await ingestConversation({
      workspace: h.root,
      history: [{ role: "user", text: "A valid hot record." }],
    });
    const corruptEpisodeId = `episode_${"a".repeat(64)}`;
    await writeJson(seeded.snapshot.paths.chunk(corruptEpisodeId), { corrupt: true });

    const output = await h.run("@sync Continue even if repair is partial.");

    expect(contextCount(output.getText())).toBe(1);
    expect(output.getText()).toContain("archive index could not be repaired");
    expect(output.getText()).not.toContain("@sync");
  });

  it("reports an unreadable inventory instead of claiming corrupt memory is empty", async () => {
    const h = await harness({ memoryMode: "manual", autoCapture: false });
    await writeFile(join(h.root, "facts.json"), "{not valid json", "utf8");

    const output = await h.run("@memory Read whatever is stored.");

    expect(output.getText()).toContain("Stored memory could not be read");
    expect(output.getText()).not.toContain("No prior stored memory is available");
  });

  it("off mode leaves literal triggers untouched and writes nothing", async () => {
    const h = await harness({ memoryMode: "off" });
    const output = await h.run("Keep @memory and @sync literal.");

    expect(output.getText()).toBe("Keep @memory and @sync literal.");
    expect(await pathExists(join(h.root, ".lit-memory-keeper"))).toBe(false);
  });

  it("legacy mode retains v2 instruction expansion", async () => {
    const h = await harness({ memoryMode: "legacy" });
    const recall = await h.run("Please @memory now.");
    expect(recall.getText()).toContain("Before replying, call memory_session_brief");

    const sync = await h.run("Please @sync now.");
    expect(sync.getText()).toContain("use the appropriate memory_* tools");
  });

  it("fails open without a workspace and emits status only for explicit recall", async () => {
    const h = await harness({ workspace: "", memoryMode: "manual" });
    const ordinary = await h.run("An ordinary workspace-free turn.");
    expect(ordinary.getText()).toBe("An ordinary workspace-free turn.");
    expect(contextCount(ordinary.getText())).toBe(0);

    const explicit = await h.run("Please @memory now.");
    expect(contextCount(explicit.getText())).toBe(1);
    expect(explicit.getText()).toContain('status="unavailable"');
    expect(explicit.getText()).not.toContain("@memory");
    expectNoToolCallInstruction(explicit.getText());
  });

  it("rejects a relative workspace instead of resolving against the LM Studio process", async () => {
    const h = await harness({ workspace: "relative-memory", memoryMode: "manual" });

    const ordinary = await h.run("Do not write outside the configured absolute workspace.");
    expect(ordinary.getText()).toBe("Do not write outside the configured absolute workspace.");

    const explicit = await h.run("@memory explain the setup problem.");
    expect(explicit.getText()).toContain("configured LIT Memory Keeper workspace is invalid");
    expect(explicit.getText()).toContain("absolute path");
  });

  it("keeps an injected workspace marker on one unambiguous line", async () => {
    const h = await harness({ autoInjectWorkspace: true, memoryMode: "manual" });
    h.config.workspace = join(h.root, "folder]marker");

    const output = await h.run("A marker-safe turn.");
    const [marker] = output.getText().split("\n");
    expect(marker).toMatch(/^\[lit-memory-keeper workspace: .*folder\)marker\]$/u);
    expect(marker.match(/\]/g)).toHaveLength(1);
  });

  it("ignores commands inside code, email addresses, and word substrings", async () => {
    const h = await harness({ memoryMode: "manual", autoCapture: false });
    const input = [
      "`@memory`",
      "```txt",
      "@sync",
      "```",
      "dev@memory.example and @memoryish",
      "write \\@memory literally",
      "https://example.test/docs/@sync",
    ].join("\n");
    const output = await h.run(input);

    expect(output.getText()).toBe(input);
    expect(contextCount(output.getText())).toBe(0);
    expectNoToolCallInstruction(output.getText());
  });

  it("coalesces repeated equal commands into one repair block", async () => {
    const h = await harness({
      memoryMode: "manual",
      autoCapture: false,
      triggerWord: "@go",
      syncTriggerWord: "@go",
    });
    await seedFact(h.root, "bridge-state", "The eastern bridge is closed.");

    const output = await h.run("@GO Please @go refresh this.");
    expect(contextCount(output.getText())).toBe(1);
    expect(output.getText()).toContain('depth="repair"');
    expect(output.getText().toLowerCase()).not.toContain("@go");
    expectNoToolCallInstruction(output.getText());
  });
});

describe("capture boundaries", () => {
  it("does not create a false root or advance cadence when history is unavailable", async () => {
    const h = await harness();
    h.setHistoryFailure(true);

    const output = await h.run("This turn must not become a synthetic root.");

    expect(output.getText()).toBe("This turn must not become a synthetic root.");
    expect(await pathExists(join(h.root, ".lit-memory-keeper"))).toBe(false);
    expect(h.debug).toHaveBeenCalledWith(expect.stringContaining("unable to read chat history"));
  });

  it("does not suppress the saved journal head when capture is disabled", async () => {
    const h = await harness({ memoryMode: "manual", autoCapture: false });
    await ingestConversation({
      workspace: h.root,
      history: [
        { role: "user", text: "Store this older branch." },
        {
          role: "assistant",
          text: "SAVED-JOURNAL-HEAD: the brass astrolabe belongs to Mira.",
        },
      ],
    });

    const output = await h.run("@memory What was saved?");
    expect(output.getText()).toContain("SAVED-JOURNAL-HEAD");
    expect(output.getText()).not.toContain("No prior stored memory is available");
  });

  it("advances distinct cadence decisions when autoCapture is false", async () => {
    const h = await harness({
      autoCapture: false,
      recallCooldownTurns: 0,
      checkpointTurns: 2,
    });
    await seedFact(h.root, "garden-gate", "The garden gate opens inward.");
    h.setHistory(Chat.from([
      { role: "user", content: "A pre-existing visible chat turn." },
      { role: "assistant", content: "Visible, but not journaled." },
    ]));

    const first = await h.run("First uncaptured decision.");
    expect(contextCount(first.getText())).toBe(0);
    h.setHistory(Chat.from([
      { role: "user", content: "A pre-existing visible chat turn." },
      { role: "assistant", content: "Visible, but not journaled." },
      { role: "user", content: "First uncaptured decision." },
      { role: "assistant", content: "Still visible." },
    ]));
    const second = await h.run("Second uncaptured decision.");

    expect(contextCount(second.getText())).toBe(1);
    expect(second.getText()).toContain("garden gate opens inward");
    expect(await pathExists(join(h.root, ".lit-memory-keeper", "journal", "active.jsonl"))).toBe(false);
    const [state] = await recallBranchStates(h.root);
    expect(state.totalUserTurns).toBe(2);
  });

  it("isolates cooldown state between distinct chat roots sharing one workspace", async () => {
    const h = await harness({ recallCooldownTurns: 10, checkpointTurns: 0 });
    await seedFact(h.root, "shared-secret", "The shared secret is ORCHID-91.");

    h.setHistory(Chat.from([
      { role: "user", content: "Chat A begins here." },
      { role: "assistant", content: "A acknowledged." },
    ]));
    const fromA = await h.run("Remember the shared-secret for chat A?");
    expect(contextCount(fromA.getText())).toBe(1);

    h.setHistory(Chat.from([
      { role: "user", content: "Chat B has a different root." },
      { role: "assistant", content: "B acknowledged." },
    ]));
    const fromB = await h.run("Remember the shared-secret for chat B?");
    expect(contextCount(fromB.getText())).toBe(1);

    const files = await readdir(join(h.root, ".lit-memory-keeper", "recall"));
    expect(files).toHaveLength(2);
  });

  it("atomically retains concurrent fork decisions on the same chat root", async () => {
    const h = await harness({ memoryMode: "manual", autoCapture: false });
    h.setHistory(Chat.from([
      { role: "user", content: "One stable root message." },
      { role: "assistant", content: "Root acknowledged." },
    ]));

    await Promise.all([
      h.run("Concurrent decision alpha."),
      h.run("Concurrent decision beta."),
    ]);

    const states = await recallBranchStates(h.root);
    expect(states).toHaveLength(2);
    expect(states.reduce((sum, state) => sum + Number(state.totalUserTurns), 0)).toBe(2);
    const processed = new Set(states.flatMap((state) => (
      Array.isArray(state.processedDecisionIds) ? state.processedDecisionIds : []
    )));
    expect(processed.size).toBe(2);
  });

  it("never injects an abandoned branch preview when a mixed archive chunk is corrupt", async () => {
    const h = await harness({ memoryMode: "manual", autoCapture: false });
    const branchA = [
      { role: "user" as const, text: "A shared beginning." },
      { role: "assistant" as const, text: "The beginning is acknowledged." },
      { role: "user" as const, text: "A-ONLY-SENTINEL belongs to the visible branch." },
      { role: "assistant" as const, text: "Visible branch response." },
      { role: "user" as const, text: "A visible record left for the mixed episode." },
    ];
    const branchB = [
      ...branchA.slice(0, 2),
      { role: "user" as const, text: "B-ABANDONED-SENTINEL must stay hidden." },
      { role: "assistant" as const, text: "Abandoned branch response one." },
      { role: "user" as const, text: "Abandoned branch response two." },
      { role: "assistant" as const, text: "Abandoned branch tail." },
    ];

    await ingestConversation({
      workspace: h.root,
      history: branchA,
      activeLimit: 4,
      episodeSize: 4,
    });
    await ingestConversation({
      workspace: h.root,
      history: branchB,
      activeLimit: 4,
      episodeSize: 4,
    });
    const snapshot = await loadJournalSnapshot(h.root);
    expect(snapshot.archiveIndex.chunks).toHaveLength(2);
    const mixed = snapshot.archiveIndex.chunks[1];
    await writeJson(snapshot.paths.chunk(mixed.episodeId), { corrupt: true });

    h.setHistory(Chat.from(branchA.map((message) => ({
      role: message.role,
      content: message.text,
    }))));
    const output = await h.run("@memory What about B-ABANDONED-SENTINEL?");

    expect(contextCount(output.getText())).toBe(1);
    expect(output.getText()).not.toContain("B-ABANDONED-SENTINEL must stay hidden");
    expect(output.getText()).toContain("A-ONLY-SENTINEL");
  });

  it("strips a prior injected block before journaling visible history", async () => {
    const h = await harness({ memoryMode: "manual" });
    const decorated = [
      LIT_MEMORY_KEEPER_CONTEXT_START_MARKER,
      "PRIVATE-INJECTED-SENTINEL",
      LIT_MEMORY_KEEPER_CONTEXT_END_MARKER,
      "",
      "Keep this authentic user sentence.",
    ].join("\n");
    h.setHistory(Chat.from([
      { role: "user", content: decorated },
      { role: "assistant", content: "A normal response." },
    ]));

    await h.run("Capture the next clean turn too.");
    const snapshot = await loadJournalSnapshot(h.root);
    expect(snapshot.activeRecords.some(
      (record) => record.text === "Keep this authentic user sentence.",
    )).toBe(true);
    expect(snapshot.activeRecords.every(
      (record) => !record.text.includes("PRIVATE-INJECTED-SENTINEL")
        && !record.text.includes(LIT_MEMORY_KEEPER_CONTEXT_START_MARKER),
    )).toBe(true);
  });

  it("preserves non-text message parts when replacing prompt text", async () => {
    const h = await harness();
    const input = ChatMessage.from({
      role: "user",
      content: [
        { type: "text", text: "Please inspect the attached map." },
        {
          type: "file",
          name: "map.png",
          identifier: "test-map-file",
          sizeBytes: 42,
          fileType: "image",
        },
      ],
    });
    expect(input.hasFiles()).toBe(true);

    const output = await h.run(input);
    expect(output.hasFiles()).toBe(true);
    expect(output.getText()).toBe("Please inspect the attached map.");
    expectNoToolCallInstruction(output.getText());
  });
});
