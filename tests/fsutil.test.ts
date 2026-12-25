// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureDirs,
  loadAllCharacters,
  paths,
  readJson,
  readRecentEvents,
  withWorkspaceLock,
  writeJson,
} from "../src/fsutil.js";

const temporaryDirectories: string[] = [];

async function workspace(): Promise<ReturnType<typeof paths>> {
  const root = await mkdtemp(join(tmpdir(), "lit-memory-keeper-fsutil-"));
  temporaryDirectories.push(root);
  const result = paths(root);
  await ensureDirs(result);
  return result;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("filesystem safety", () => {
  it("treats a zero recent-event limit as zero events", async () => {
    const P = await workspace();
    await writeFile(
      P.events,
      [
        JSON.stringify({ timestamp: "1", importance: "minor", content: "one" }),
        JSON.stringify({ timestamp: "2", importance: "major", content: "two" }),
      ].join("\n") + "\n",
      "utf8",
    );

    await expect(readRecentEvents(P, 0)).resolves.toEqual([]);
  });

  it("surfaces a corrupt character instead of pretending the cast is empty", async () => {
    const P = await workspace();
    await writeFile(join(P.characters, "broken.json"), "{not json", "utf8");

    await expect(loadAllCharacters(P)).rejects.toThrow("Corrupt JSON");
  });

  it("serializes workspace read-modify-write mutations", async () => {
    const P = await workspace();
    const counter = join(P.root, "counter.json");
    await writeJson(counter, { value: 0 });

    await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        withWorkspaceLock(
          process.platform === "win32" && index % 2 === 0
            ? P.root.toUpperCase()
            : P.root,
          async () => {
          const current = await readJson<{ value: number }>(counter, { value: 0 });
          await Promise.resolve();
          await writeJson(counter, { value: current.value + 1 });
          },
        ),
      ),
    );

    expect(JSON.parse(await readFile(counter, "utf8"))).toEqual({ value: 24 });
  });
});
