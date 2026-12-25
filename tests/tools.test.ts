// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { afterEach, describe, expect, it } from "vitest";
import { appendFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolsProvider } from "../src/tools.js";

const temporaryDirectories: string[] = [];

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "lit-memory-keeper-tools-"));
  temporaryDirectories.push(root);
  const values: Record<string, unknown> = {
    workspace: root,
    exposeLegacyTools: true,
  };
  const controller = {
    getPluginConfig: () => ({ get: (key: string) => values[key] }),
    getGlobalPluginConfig: () => ({ get: () => "" }),
  };
  const tools = await toolsProvider(controller as never);
  const invoke = async (name: string, args: Record<string, unknown> = {}) => {
    const found = tools.find((candidate) => candidate.name === name) as any;
    if (!found) throw new Error(`Missing tool ${name}`);
    return found.implementation(args, {});
  };
  return { root, invoke };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("legacy tool compatibility", () => {
  it("hides granular tools by default and exposes them in legacy mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "lit-memory-keeper-tools-hidden-"));
    temporaryDirectories.push(root);
    const values: Record<string, unknown> = { workspace: root };
    const controller = {
      getPluginConfig: () => ({ get: (key: string) => values[key] }),
      getGlobalPluginConfig: () => ({ get: () => "" }),
    };

    await expect(toolsProvider(controller as never)).resolves.toEqual([]);
    values.memoryMode = "legacy";
    await expect(toolsProvider(controller as never)).resolves.toHaveLength(17);
    values.memoryMode = "off";
    values.exposeLegacyTools = true;
    await expect(toolsProvider(controller as never)).resolves.toEqual([]);
  });

  it("stores special fact keys and never returns inherited object properties", async () => {
    const { root, invoke } = await harness();
    expect(await invoke("memory_fact_get", { key: "constructor" })).toContain("not set");
    expect(await invoke("memory_fact_delete", { key: "toString" })).toContain("not set");
    for (const key of ["__proto__", "constructor", "toString"]) {
      await invoke("memory_fact_set", { key, value: `saved ${key}` });
      expect(await invoke("memory_fact_get", { key })).toBe(`saved ${key}`);
    }
    const facts = JSON.parse(await readFile(join(root, "facts.json"), "utf8"));
    expect(Object.keys(facts)).toHaveLength(3);
    await invoke("memory_fact_delete", { key: "__proto__" });
    expect(await invoke("memory_fact_get", { key: "__proto__" })).toContain("not set");
  });

  it("can save, read, and delete characters named after Windows devices", async () => {
    const { root, invoke } = await harness();
    for (const name of ["CON", "NUL", "AUX", "COM1", "LPT9"]) {
      await invoke("memory_character_upsert", { name, notes: `profile ${name}` });
      expect(await invoke("memory_character_get", { name })).toContain(`profile ${name}`);
    }
    const files = await readdir(join(root, "characters"));
    expect(files).toHaveLength(5);
    expect(files.every((file) => !/^(con|nul|aux|com1|lpt9)\./i.test(file))).toBe(true);
    await invoke("memory_character_delete", { name: "CON" });
    expect(await invoke("memory_character_get", { name: "CON" })).toContain("not found");
  });

  it("preserves concurrent fact updates", async () => {
    const { root, invoke } = await harness();

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        invoke("memory_fact_set", { key: `fact-${index}`, value: `value-${index}` }),
      ),
    );

    const facts = JSON.parse(await readFile(join(root, "facts.json"), "utf8"));
    expect(Object.keys(facts)).toHaveLength(20);
    expect(facts["fact-7"]).toBe("value-7");
  });

  it("stores distinct non-Latin character names without filename collisions", async () => {
    const { root, invoke } = await harness();

    await invoke("memory_character_upsert", { name: "李雷", notes: "first profile" });
    await invoke("memory_character_upsert", { name: "王芳", notes: "second profile" });

    await expect(invoke("memory_character_get", { name: "李雷" })).resolves.toContain(
      "first profile",
    );
    await expect(invoke("memory_character_get", { name: "王芳" })).resolves.toContain(
      "second profile",
    );
    await expect(readdir(join(root, "characters"))).resolves.toHaveLength(2);
  });

  it("archives old non-pivotal events before compacting the legacy view", async () => {
    const { root, invoke } = await harness();
    await invoke("memory_event_log", { content: "old minor", importance: "minor" });
    await invoke("memory_event_log", { content: "old major", importance: "major" });
    await invoke("memory_event_log", { content: "old pivotal", importance: "pivotal" });
    await invoke("memory_event_log", { content: "recent one", importance: "minor" });
    await invoke("memory_event_log", { content: "recent two", importance: "minor" });

    const result = await invoke("memory_event_compact", { keep: 2 });
    expect(result).toContain("archived 2");

    const live = (await readFile(join(root, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(live.map((event) => event.content)).toEqual([
      "old pivotal",
      "recent one",
      "recent two",
    ]);

    const archived = (await readFile(
      join(root, ".lit-memory-keeper", "legacy-events-archive.jsonl"),
      "utf8",
    ))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(archived.map((event) => event.content)).toEqual(["old minor", "old major"]);
  });

  it("does not leak the full timeline when recent_events is zero", async () => {
    const { invoke } = await harness();
    await invoke("memory_event_log", { content: "must stay out of brief" });

    const brief = await invoke("memory_session_brief", { recent_events: 0 });
    expect(brief).toContain("Recent Events (last 0)");
    expect(brief).not.toContain("must stay out of brief");
  });

  it("refuses to compact a malformed timeline instead of deleting bad lines", async () => {
    const { root, invoke } = await harness();
    await invoke("memory_event_log", { content: "valid event" });
    const timeline = join(root, "events.jsonl");
    await appendFile(timeline, "{broken json\n", "utf8");
    const before = await readFile(timeline, "utf8");

    await expect(invoke("memory_event_compact", { keep: 1 })).rejects.toThrow(
      "Corrupt event JSONL",
    );
    await expect(readFile(timeline, "utf8")).resolves.toBe(before);
  });
});
