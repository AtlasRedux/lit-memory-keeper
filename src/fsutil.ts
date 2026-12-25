// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import {
  readFile, writeFile, appendFile, mkdir, readdir, unlink, stat, rename,
} from "fs/promises";
import { join, resolve } from "path";
import { createHash, randomUUID } from "crypto";

export interface Paths {
  root: string;
  characters: string;
  events: string;
  threads: string;
  facts: string;
  session: string;
}

export function paths(workspace: string): Paths {
  const root = resolve(workspace);
  return {
    root,
    characters: join(root, "characters"),
    events: join(root, "events.jsonl"),
    threads: join(root, "threads.json"),
    facts: join(root, "facts.json"),
    session: join(root, "session.json"),
  };
}

export const iso = () => new Date().toISOString();

const mutationQueues = new Map<string, Promise<void>>();

/**
 * Serialize read/modify/write operations within this plugin process. LM Studio can
 * execute multiple tool calls concurrently; without a workspace queue, two calls
 * can both read the same snapshot and the later rename silently loses the first
 * update.
 */
export async function withWorkspaceLock<T>(
  workspace: string,
  action: () => Promise<T>,
): Promise<T> {
  const resolvedWorkspace = resolve(workspace);
  const key = process.platform === "win32"
    ? resolvedWorkspace.toLowerCase()
    : resolvedWorkspace;
  const previous = mutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const tail = previous.then(() => gate);
  mutationQueues.set(key, tail);

  await previous;
  try {
    return await action();
  } finally {
    release();
    if (mutationQueues.get(key) === tail) mutationQueues.delete(key);
  }
}

export const legacySlug = (s: string) =>
  String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "unnamed";

export const isWindowsDeviceName = (s: string) =>
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s);

/**
 * Keep familiar ASCII filenames while disambiguating names whose old slugging
 * was lossy (for example every fully non-Latin name became `unnamed.json`).
 */
export const slug = (s: string) => {
  const input = String(s).normalize("NFKC").trim();
  const base = legacySlug(input);
  const whitespaceCanonical = input.toLowerCase().replace(/\s+/g, "-");
  if (base !== "unnamed" && !isWindowsDeviceName(base) && whitespaceCanonical === base) return base;
  const hash = createHash("sha256").update(input.toLowerCase()).digest("hex").slice(0, 10);
  return `${base === "unnamed" ? "character" : base}-${hash}`;
};

export async function ensureDirs(P: Paths): Promise<void> {
  await mkdir(P.characters, { recursive: true });
}

/** Atomic write using a unique sibling temp file, then rename over the target. */
export async function writeTextAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
  } catch (error) {
    try { await unlink(tmp); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/** Atomic pretty-printed JSON write. */
export async function writeJson(path: string, data: unknown): Promise<void> {
  await writeTextAtomic(path, JSON.stringify(data, null, 2));
}

/** Read JSON. Missing → fallback. Corrupt → throws. */
export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (e: any) {
    if (e?.code === "ENOENT") return fallback;
    throw new Error(`Corrupt JSON at ${path}: ${e?.message ?? e}`);
  }
}

export interface CharacterRecord {
  name: string;
  persona?: string;
  voice?: string;
  voice_samples?: string[];
  boundaries?: string;
  relationships?: string;
  current_state?: string;
  notes?: string;
  last_updated?: string;
}

export async function loadAllCharacters(P: Paths): Promise<CharacterRecord[]> {
  let files: string[];
  try {
    files = await readdir(P.characters);
  } catch (e: any) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }

  const out: CharacterRecord[] = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const c = await readJson<CharacterRecord | null>(join(P.characters, f), null);
    if (c) out.push(c);
  }
  return out.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
}

export interface EventRecord {
  timestamp: string;
  importance: "minor" | "major" | "pivotal";
  content: string;
}

export async function readRecentEvents(P: Paths, n: number): Promise<EventRecord[]> {
  if (n <= 0) return [];
  try {
    const raw = await readFile(P.events, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim());
    const parsed: EventRecord[] = [];
    for (const line of lines) {
      try { parsed.push(JSON.parse(line) as EventRecord); } catch { /* skip bad line */ }
    }
    return parsed.slice(-n);
  } catch (e: any) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
}

export interface ThreadRecord {
  id: string;
  description: string;
  status: "open" | "resolved";
  resolution?: string;
  created: string;
  updated: string;
}

export { readFile, writeFile, appendFile, unlink, stat, rename, join, mkdir };
