// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import {
  tool,
  type Tool,
  type ToolsProviderController,
} from "@lmstudio/sdk";
import { z } from "zod";
import { join } from "path";
import {
  paths,
  iso,
  slug,
  legacySlug,
  isWindowsDeviceName,
  ensureDirs,
  writeJson,
  writeTextAtomic,
  readJson,
  loadAllCharacters,
  readRecentEvents,
  readFile,
  appendFile,
  unlink,
  stat,
  mkdir,
  withWorkspaceLock,
  type Paths,
  type ThreadRecord,
  type CharacterRecord,
  type EventRecord,
} from "./fsutil.js";
import { resolveWorkspace } from "./workspace.js";
import { loadJournalSnapshot } from "./journal.js";
import { configSchematics } from "./config.js";
import { memoryStorageRoot } from "./branding.js";

/**
 * Resolve workspace from config and ensure its directory layout exists.
 * All tool implementations start with this one call — the model never
 * passes a workspace argument.
 */
async function wsPaths(ctl: ToolsProviderController): Promise<Paths> {
  const P = paths(resolveWorkspace(ctl));
  await ensureDirs(P);
  return P;
}

function canonicalCharacterName(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

async function characterFilePath(P: Paths, name: string): Promise<string> {
  const current = join(P.characters, slug(name) + ".json");
  const legacy = join(P.characters, legacySlug(name) + ".json");
  if (current === legacy) return current;

  const currentRecord = await readJson<CharacterRecord | null>(current, null);
  if (currentRecord) return current;
  // Legacy device filenames are not portable and may address a device on Windows.
  if (process.platform === "win32" && isWindowsDeviceName(legacySlug(name))) return current;
  const legacyRecord = await readJson<CharacterRecord | null>(legacy, null);
  return legacyRecord
    && canonicalCharacterName(legacyRecord.name) === canonicalCharacterName(name)
    ? legacy
    : current;
}

export async function toolsProvider(ctl: ToolsProviderController): Promise<Tool[]> {
  const config = ctl.getPluginConfig(configSchematics);
  const mode = String(config.get("memoryMode") ?? "balanced");
  const exposeLegacyTools = config.get("exposeLegacyTools") === true;
  if (mode === "off" || (!exposeLegacyTools && mode !== "legacy")) return [];

  const tools: Tool[] = [];

  // ══════════════════════════════════════════════════════════════════
  // SESSION
  // ══════════════════════════════════════════════════════════════════
  tools.push(tool({
    name: "memory_session_set",
    description:
      "Manually correct or pin the current session frame. Only provided fields " +
      "change. Ordinary turns are captured automatically, so do not call this on " +
      "every reply.",
    parameters: {
      scene: z.string().optional().describe("Current scene description"),
      location: z.string().optional().describe("Where the action takes place"),
      participants: z.array(z.string()).optional().describe("Character names currently present"),
      mood: z.string().optional().describe("Tone/atmosphere of the scene"),
    },
    implementation: async (args) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        const cur = await readJson<Record<string, unknown>>(P.session, {});
        const patch = Object.fromEntries(
          Object.entries(args).filter(([, v]) => v !== undefined),
        );
        const next = { ...cur, ...patch, last_updated: iso() };
        await writeJson(P.session, next);
        return "Session updated.";
      });
    },
  }));

  tools.push(tool({
    name: "memory_session_brief",
    description:
      "Manually inspect a formatted legacy-state brief. Automatic recall is handled " +
      "by the plugin preprocessor; normal replies do not need to call this tool.",
    parameters: {
      recent_events: z.number().int().min(0).optional()
        .describe("How many recent events to include (default 15)"),
    },
    implementation: async ({ recent_events = 15 }) => {
      const P = await wsPaths(ctl);
      const [session, threads, facts, chars, events] = await Promise.all([
        readJson<Record<string, any>>(P.session, {}),
        readJson<ThreadRecord[]>(P.threads, []),
        readJson<Record<string, string>>(P.facts, {}),
        loadAllCharacters(P),
        readRecentEvents(P, recent_events),
      ]);

      const L: string[] = [`# Memory Brief`, `_Workspace: ${P.root}_`, ""];

      L.push("## Session");
      if (!Object.keys(session).length) {
        L.push("_(no session set)_");
      } else {
        if (session.scene) L.push(`- **Scene**: ${session.scene}`);
        if (session.location) L.push(`- **Location**: ${session.location}`);
        if (Array.isArray(session.participants) && session.participants.length) {
          L.push(`- **Participants**: ${session.participants.join(", ")}`);
        }
        if (session.mood) L.push(`- **Mood**: ${session.mood}`);
        if (session.last_updated) L.push(`- _updated: ${session.last_updated}_`);
      }
      L.push("");

      L.push(`## Characters (${chars.length})`);
      if (!chars.length) L.push("_(none)_");
      else for (const c of chars) {
        L.push(`### ${c.name}`);
        if (c.persona) L.push(`- **Persona**: ${c.persona}`);
        if (c.voice) L.push(`- **Voice**: ${c.voice}`);
        if (Array.isArray(c.voice_samples) && c.voice_samples.length) {
          L.push(`- **Voice samples**: ${c.voice_samples.map((s) => `"${s}"`).join(" | ")}`);
        }
        if (c.boundaries) L.push(`- **Boundaries**: ${c.boundaries}`);
        if (c.relationships) L.push(`- **Relationships**: ${c.relationships}`);
        if (c.current_state) L.push(`- **Current state**: ${c.current_state}`);
        if (c.notes) L.push(`- **Notes**: ${c.notes}`);
      }
      L.push("");

      const open = threads.filter((t) => t.status === "open");
      L.push(`## Open Threads (${open.length})`);
      if (!open.length) L.push("_(none)_");
      else for (const t of open) L.push(`- **${t.id}**: ${t.description}`);
      L.push("");

      L.push(`## World Facts (${Object.keys(facts).length})`);
      if (!Object.keys(facts).length) L.push("_(none)_");
      else for (const [k, v] of Object.entries(facts)) L.push(`- **${k}**: ${v}`);
      L.push("");

      L.push(`## Recent Events (last ${events.length})`);
      if (!events.length) L.push("_(none)_");
      else for (const e of events) {
        const imp = e.importance && e.importance !== "minor" ? ` **[${e.importance}]**` : "";
        L.push(`- _${e.timestamp}_${imp}: ${e.content}`);
      }

      return L.join("\n");
    },
  }));

  // ══════════════════════════════════════════════════════════════════
  // CHARACTERS
  // ══════════════════════════════════════════════════════════════════
  tools.push(tool({
    name: "memory_character_upsert",
    description:
      "Manually pin or correct a character profile. Only provided fields change; " +
      "omitted fields keep prior values. Do not mirror every conversational mention.",
    parameters: {
      name: z.string().describe("Canonical character name"),
      persona: z.string().optional().describe("Personality, appearance, core traits"),
      voice: z.string().optional().describe("Speech style and mannerisms"),
      voice_samples: z.array(z.string()).optional().describe("Short verbatim signature dialogue lines showing how this character talks"),
      boundaries: z.string().optional().describe("Hard limits, survival instincts, or non-negotiable red lines"),
      relationships: z.string().optional().describe("Current trust, friction, grudges, leverage, or dynamic with other characters"),
      current_state: z.string().optional().describe("Current emotional/physical state, recent arc"),
      notes: z.string().optional().describe("Misc details. REPLACES existing notes — read first with memory_character_get to append."),
    },
    implementation: async ({ name, ...fields }) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        const file = await characterFilePath(P, name);
        const existing = await readJson<CharacterRecord>(file, { name });
        const patch = Object.fromEntries(
          Object.entries(fields).filter(([, v]) => v !== undefined),
        );
        const next: CharacterRecord = { ...existing, name, ...patch, last_updated: iso() };
        await writeJson(file, next);
        return `Character "${name}" saved.`;
      });
    },
  }));

  tools.push(tool({
    name: "memory_character_get",
    description: "Fetch a single character's full record as JSON.",
    parameters: { name: z.string() },
    implementation: async ({ name }) => {
      const P = await wsPaths(ctl);
      const c = await readJson<CharacterRecord | null>(await characterFilePath(P, name), null);
      if (!c) return `Error: Character "${name}" not found.`;
      return JSON.stringify(c, null, 2);
    },
  }));

  tools.push(tool({
    name: "memory_character_list",
    description: "List all stored characters with a one-line summary each.",
    parameters: {},
    implementation: async () => {
      const P = await wsPaths(ctl);
      const chars = await loadAllCharacters(P);
      if (!chars.length) return "No characters stored.";
      return chars
        .map((c) => `- ${c.name}${c.current_state ? ` — ${c.current_state}` : ""}`)
        .join("\n");
    },
  }));

  tools.push(tool({
    name: "memory_character_delete",
    description: "Permanently remove a character record.",
    parameters: { name: z.string() },
    implementation: async ({ name }) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        try {
          await unlink(await characterFilePath(P, name));
          return `Character "${name}" deleted.`;
        } catch {
          return `Error: Character "${name}" not found.`;
        }
      });
    },
  }));

  // ══════════════════════════════════════════════════════════════════
  // EVENTS
  // ══════════════════════════════════════════════════════════════════
  tools.push(tool({
    name: "memory_event_log",
    description:
      "Manually pin one distilled, durable event. Conversation turns are already " +
      "captured automatically; use this only when an event deserves an explicit " +
      "semantic marker. Keep it to one paragraph.",
    parameters: {
      content: z.string().describe("What happened, in one paragraph"),
      importance: z.enum(["minor", "major", "pivotal"]).optional()
        .describe("Event weight (default minor). 'pivotal' survives compaction."),
    },
    implementation: async ({ content, importance = "minor" }) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        const entry: EventRecord = { timestamp: iso(), importance, content };
        await appendFile(P.events, JSON.stringify(entry) + "\n", "utf8");
        return "Event logged.";
      });
    },
  }));

  tools.push(tool({
    name: "memory_event_recent",
    description: "Return the last N events from the timeline, oldest first.",
    parameters: {
      n: z.number().int().min(1).optional().describe("How many (default 20)"),
    },
    implementation: async ({ n = 20 }) => {
      const P = await wsPaths(ctl);
      const events = await readRecentEvents(P, n);
      if (!events.length) return "Timeline is empty.";
      return events
        .map((e) => `[${e.timestamp}] (${e.importance}) ${e.content}`)
        .join("\n\n");
    },
  }));

  tools.push(tool({
    name: "memory_event_compact",
    description:
      "Trim the timeline, keeping only the most recent N events plus ALL " +
      "'pivotal' events from older history. Call only when the timeline is long.",
    parameters: {
      keep: z.number().int().min(1).optional()
        .describe("How many recent to keep (default 50)"),
    },
    implementation: async ({ keep = 50 }) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        let parsed: EventRecord[];
        try {
          const raw = await readFile(P.events, "utf8");
          const lines = raw.split("\n").filter((line) => line.trim());
          parsed = lines.map((line, index) => {
            try {
              return JSON.parse(line) as EventRecord;
            } catch (error) {
              throw new Error(
                `Corrupt event JSONL at ${P.events}, line ${index + 1}: ${String(error)}`,
              );
            }
          });
        } catch (e: any) {
          if (e?.code === "ENOENT") return "Timeline is empty.";
          throw e;
        }
        if (parsed.length <= keep) {
          return `No compaction needed (${parsed.length} entries, threshold ${keep}).`;
        }
        const recent = parsed.slice(-keep);
        const older = parsed.slice(0, -keep);
        const pivotalOlder = older.filter((e) => e.importance === "pivotal");
        const droppedEvents = older.filter((e) => e.importance !== "pivotal");
        const kept = [...pivotalOlder, ...recent];

        // v3 compaction cascades old events into a lossless archive before trimming
        // the legacy materialized timeline view.
        if (droppedEvents.length) {
          const internal = memoryStorageRoot(P.root);
          await mkdir(internal, { recursive: true });
          const archive = join(internal, "legacy-events-archive.jsonl");
          const archivedAt = iso();
          await appendFile(
            archive,
            droppedEvents
              .map((event) => JSON.stringify({ ...event, archived_at: archivedAt }))
              .join("\n") + "\n",
            "utf8",
          );
        }

        await writeTextAtomic(
          P.events,
          kept.map((e) => JSON.stringify(e)).join("\n") + "\n",
        );
        return `Compacted. Kept ${kept.length} (${pivotalOlder.length} pivotal older + ${recent.length} recent), archived ${droppedEvents.length}.`;
      });
    },
  }));

  // ══════════════════════════════════════════════════════════════════
  // THREADS
  // ══════════════════════════════════════════════════════════════════
  tools.push(tool({
    name: "memory_thread_add",
    description:
      "Manually pin an important unresolved arc, commitment, or question. Automatic " +
      "turn capture makes routine per-reply calls unnecessary.",
    parameters: {
      id: z.string().describe("Short thread id, e.g. 'missing-letter'. Must be unique."),
      description: z.string().describe("What the thread is about"),
    },
    implementation: async ({ id, description }) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        const threads = await readJson<ThreadRecord[]>(P.threads, []);
        if (threads.some((t) => t.id === id)) return `Error: Thread "${id}" already exists.`;
        const now = iso();
        threads.push({ id, description, status: "open", created: now, updated: now });
        await writeJson(P.threads, threads);
        return `Thread "${id}" opened.`;
      });
    },
  }));

  tools.push(tool({
    name: "memory_thread_resolve",
    description: "Mark an open thread as resolved with a resolution note.",
    parameters: {
      id: z.string(),
      resolution: z.string().describe("How the thread resolved"),
    },
    implementation: async ({ id, resolution }) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        const threads = await readJson<ThreadRecord[]>(P.threads, []);
        const t = threads.find((x) => x.id === id);
        if (!t) return `Error: Thread "${id}" not found.`;
        if (t.status === "resolved") return `Error: Thread "${id}" is already resolved.`;
        t.status = "resolved";
        t.resolution = resolution;
        t.updated = iso();
        await writeJson(P.threads, threads);
        return `Thread "${id}" resolved.`;
      });
    },
  }));

  tools.push(tool({
    name: "memory_thread_list",
    description: "List threads. Open-only by default; pass include_resolved for full history.",
    parameters: { include_resolved: z.boolean().optional() },
    implementation: async ({ include_resolved = false }) => {
      const P = await wsPaths(ctl);
      const threads = await readJson<ThreadRecord[]>(P.threads, []);
      const filtered = include_resolved ? threads : threads.filter((t) => t.status === "open");
      if (!filtered.length) return include_resolved ? "No threads recorded." : "No open threads.";
      return filtered
        .map((t) => `[${t.status}] ${t.id}: ${t.description}${t.resolution ? `\n    → ${t.resolution}` : ""}`)
        .join("\n");
    },
  }));

  // ══════════════════════════════════════════════════════════════════
  // FACTS
  // ══════════════════════════════════════════════════════════════════
  tools.push(tool({
    name: "memory_fact_set",
    description:
      "Manually pin or correct a durable world/relationship fact. Use a short stable " +
      "key. This overwrites the legacy materialized value.",
    parameters: { key: z.string(), value: z.string() },
    implementation: async ({ key, value }) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        const facts = await readJson<Record<string, string>>(P.facts, {});
        Object.defineProperty(facts, key, {
          value, enumerable: true, configurable: true, writable: true,
        });
        await writeJson(P.facts, facts);
        return `Fact "${key}" set.`;
      });
    },
  }));

  tools.push(tool({
    name: "memory_fact_get",
    description: "Read one fact by key.",
    parameters: { key: z.string() },
    implementation: async ({ key }) => {
      const P = await wsPaths(ctl);
      const facts = await readJson<Record<string, string>>(P.facts, {});
      if (!Object.prototype.hasOwnProperty.call(facts, key)) return `Error: Fact "${key}" not set.`;
      return facts[key];
    },
  }));

  tools.push(tool({
    name: "memory_fact_list",
    description: "List all facts as key: value lines.",
    parameters: {},
    implementation: async () => {
      const P = await wsPaths(ctl);
      const facts = await readJson<Record<string, string>>(P.facts, {});
      const entries = Object.entries(facts);
      if (!entries.length) return "No facts stored.";
      return entries.map(([k, v]) => `${k}: ${v}`).join("\n");
    },
  }));

  tools.push(tool({
    name: "memory_fact_delete",
    description: "Remove a fact by key.",
    parameters: { key: z.string() },
    implementation: async ({ key }) => {
      const P = await wsPaths(ctl);
      return withWorkspaceLock(P.root, async () => {
        const facts = await readJson<Record<string, string>>(P.facts, {});
        if (!Object.prototype.hasOwnProperty.call(facts, key)) return `Error: Fact "${key}" not set.`;
        delete facts[key];
        await writeJson(P.facts, facts);
        return `Fact "${key}" deleted.`;
      });
    },
  }));

  // ══════════════════════════════════════════════════════════════════
  // WORKSPACE INFO
  // ══════════════════════════════════════════════════════════════════
  tools.push(tool({
    name: "memory_workspace_info",
    description: "Report storage stats for this workspace: path, counts, timeline size.",
    parameters: {},
    implementation: async () => {
      const P = await wsPaths(ctl);
      const [chars, threads, facts, journal] = await Promise.all([
        loadAllCharacters(P),
        readJson<ThreadRecord[]>(P.threads, []),
        readJson<Record<string, string>>(P.facts, {}),
        loadJournalSnapshot(P.root).catch(() => null),
      ]);
      let eventCount = 0;
      let eventSize = 0;
      try {
        const st = await stat(P.events);
        eventSize = st.size;
        const raw = await readFile(P.events, "utf8");
        eventCount = raw.split("\n").filter((l) => l.trim()).length;
      } catch { /* no events file */ }
      return [
        `Workspace: ${P.root}`,
        `Characters: ${chars.length}`,
        `Threads: ${threads.length} total, ${threads.filter((t) => t.status === "open").length} open`,
        `Facts: ${Object.keys(facts).length}`,
        `Timeline: ${eventCount} events, ${(eventSize / 1024).toFixed(1)} KB`,
        journal
          ? `Automatic journal: ${journal.state.totalRecords} turns ` +
            `(${journal.state.activeRecords} hot, ${journal.state.archivedRecords} archived ` +
            `across ${journal.state.archivedChunks} chunks)`
          : "Automatic journal: unavailable (run @sync to repair)",
      ].join("\n");
    },
  }));

  return tools;
}
