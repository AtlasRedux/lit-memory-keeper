// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import {
  ChatMessage,
  type PromptPreprocessorController,
} from "@lmstudio/sdk";
import { createHash } from "crypto";
import { mkdir } from "fs/promises";
import { join } from "path";
import { configSchematics, globalConfigSchematics } from "./config.js";
import { resolveWorkspace } from "./workspace.js";
import { memoryStorageRoot } from "./branding.js";
import {
  LIT_MEMORY_KEEPER_CONTEXT_END_MARKER,
  LIT_MEMORY_KEEPER_CONTEXT_START_MARKER,
  createJournalRecordId,
  ingestConversation,
  loadJournalSnapshot,
  normalizeJournalText,
  rebuildIndex,
  sanitizeJournalMessageText,
  stripLITMemoryKeeperInjectedContext,
  type IngestConversationResult,
  type JournalSnapshot,
} from "./journal.js";
import {
  archiveChunkIdsFromRetrievalItems,
  expandSelectedWorkspaceArchiveChunks,
  loadContextCandidates,
  toRetrievalMemoryItems,
} from "./context.js";
import {
  decideRecall,
  detectContinuityCue,
  extractTerms,
  packMemoryContext,
  parseExplicitTriggers,
  rankMemoryItems,
  type HandoffTurn,
  type MemoryItem,
  type RankedMemoryItem,
  type RecallReason,
  type RecallMode,
  type VoiceAnchor,
} from "./retrieval.js";
import {
  extractVoiceAnchors,
  selectHandoffTurns,
} from "./handoff.js";
import {
  readJson,
  withWorkspaceLock,
  writeJson,
} from "./fsutil.js";

const RECALL_STATE_VERSION = 4 as const;
const MAX_DECISION_IDS = 256;
const MAX_LAST_INCLUDED_IDS = 64;
const MAX_PRERELEASE_RECENT_INCLUDED_IDS = 256;
const MAX_RECENT_EMISSION_GROUPS = 16;
const RECENT_EMISSION_TURN_HORIZON = 24;
const MAX_RECALL_BRANCHES = 64;
const RECENT_BRANCH_SUPPRESSION = 6;
const AUTO_VISIBLE_SUPPRESSION_MESSAGES = 40;
const AUTO_VISIBLE_SUPPRESSION_CHARS = 48_000;
const MIXED_BRANCH_ARCHIVE_TAG = "journal-mixed-branch-summary";

interface RecallRuntimeState {
  version: typeof RECALL_STATE_VERSION;
  totalUserTurns: number;
  lastRecallTurn: number | null;
  lastRecallAt: string | null;
  lastSeenAt: string | null;
  lastHeadId: string | null;
  lastHistoryMessages: number;
  processedDecisionIds: string[];
  lastIncludedIds: string[];
  recentEmissions: RecallEmission[];
  lastRecallDecisionId: string | null;
}

interface RecallEmission {
  decisionId: string;
  turn: number;
  at: string | null;
  includedIds: string[];
}

interface RecallReservation {
  entryId: string;
  previous: RecallRuntimeState;
  state: RecallRuntimeState;
  currentTurn: number;
  turnsSinceRecall: number;
}

interface RecallBranchEntry {
  id: string;
  state: RecallRuntimeState;
}

interface RecallStateEnvelope {
  schemaVersion: 1;
  branches: RecallBranchEntry[];
}

const EMPTY_RECALL_STATE: RecallRuntimeState = {
  version: RECALL_STATE_VERSION,
  totalUserTurns: 0,
  lastRecallTurn: null,
  lastRecallAt: null,
  lastSeenAt: null,
  lastHeadId: null,
  lastHistoryMessages: 0,
  processedDecisionIds: [],
  lastIncludedIds: [],
  recentEmissions: [],
  lastRecallDecisionId: null,
};

const LEGACY_BRIEFING_INSTRUCTION = `
[lit-memory-keeper briefing requested]

Before replying, call memory_session_brief to load the current session,
characters, open threads, world facts, and recent events. Silently incorporate
the result. The workspace is resolved from plugin config; do not pass a
workspace argument.
`.trim();

const LEGACY_SYNC_INSTRUCTION = `
[lit-memory-keeper SYNC requested — legacy recall + catch-up]

Before replying, call memory_session_brief. Then compare the visible recent
chat with the stored state and use the appropriate memory_* tools to back-fill
missing events, characters, threads, session changes, and durable facts. Only
then reply. Tool calls are silent and take no workspace argument.
`.trim();

function stringConfig(config: { get(key: string): unknown }, key: string, fallback: string): string {
  const value = config.get(key);
  return value === undefined || value === null ? fallback : String(value).trim();
}

function booleanConfig(
  config: { get(key: string): unknown },
  key: string,
  fallback: boolean,
): boolean {
  const value = config.get(key);
  return typeof value === "boolean" ? value : fallback;
}

function numberConfig(
  config: { get(key: string): unknown },
  key: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const value = Number(config.get(key));
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, value));
}

function memoryMode(config: { get(key: string): unknown }): RecallMode {
  const value = stringConfig(config, "memoryMode", "balanced");
  return value === "off"
    || value === "manual"
    || value === "balanced"
    || value === "eager"
    || value === "legacy"
    ? value
    : "balanced";
}

function messageWithText(original: ChatMessage, replacement: string): ChatMessage {
  const copy = ChatMessage.from(original);
  copy.replaceText(replacement);
  return copy;
}

function workspaceMarkerFor(value: string): string {
  const safe = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1_024);
  return `[lit-memory-keeper workspace: ${safe || "unset - configure in Integrations panel"}]`;
}

function legacyPreprocess(
  userMessage: ChatMessage,
  triggerWord: string,
  syncTriggerWord: string,
  workspaceMarker: string,
): ChatMessage {
  let output = userMessage.getText();
  if (syncTriggerWord && output.includes(syncTriggerWord)) {
    output = output.replaceAll(syncTriggerWord, LEGACY_SYNC_INSTRUCTION);
    if (triggerWord) output = output.replaceAll(triggerWord, "");
  } else if (triggerWord && output.includes(triggerWord)) {
    output = output.replaceAll(triggerWord, LEGACY_BRIEFING_INSTRUCTION);
  }
  if (workspaceMarker) output = `${workspaceMarker}\n\n${output}`;
  return messageWithText(userMessage, output);
}

function recallStatePath(workspace: string, branchKey: string): string {
  const branchHash = createHash("sha256").update(branchKey).digest("hex").slice(0, 32);
  return join(memoryStorageRoot(workspace), "recall", `${branchHash}.json`);
}

function sanitizeRecallState(value: unknown): RecallRuntimeState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...EMPTY_RECALL_STATE };
  }
  const record = value as Partial<RecallRuntimeState> & {
    /** Flat prerelease-v3 field, retained only for migration. */
    recentIncludedIds?: unknown;
  };
  const integer = (candidate: unknown, fallback: number) =>
    Number.isInteger(candidate) && Number(candidate) >= 0 ? Number(candidate) : fallback;
  const nullableString = (candidate: unknown) =>
    typeof candidate === "string" && candidate ? candidate : null;
  const strings = (candidate: unknown, limit: number) =>
    Array.isArray(candidate)
      ? candidate.filter((item): item is string => typeof item === "string").slice(-limit)
      : [];
  const lastIncludedIds = strings(record.lastIncludedIds, MAX_LAST_INCLUDED_IDS);
  const lastRecallTurn = record.lastRecallTurn === null || record.lastRecallTurn === undefined
    ? null
    : integer(record.lastRecallTurn, 0);
  const lastRecallDecisionId = nullableString(record.lastRecallDecisionId);
  const recentEmissions = Array.isArray(record.recentEmissions)
    ? record.recentEmissions.flatMap((candidate): RecallEmission[] => {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
        const emission = candidate as Partial<RecallEmission>;
        const decisionId = nullableString(emission.decisionId);
        const includedIds = strings(emission.includedIds, MAX_LAST_INCLUDED_IDS);
        if (!decisionId || !includedIds.length) return [];
        return [{
          decisionId,
          turn: integer(emission.turn, 0),
          at: nullableString(emission.at),
          includedIds,
        }];
      }).slice(-MAX_RECENT_EMISSION_GROUPS)
    : [];
  const prereleaseIds = strings(
    record.recentIncludedIds,
    MAX_PRERELEASE_RECENT_INCLUDED_IDS,
  );
  if (!recentEmissions.length && lastRecallDecisionId && lastRecallTurn !== null) {
    const includedIds = prereleaseIds.length ? prereleaseIds : lastIncludedIds;
    if (includedIds.length) {
      recentEmissions.push({
        decisionId: lastRecallDecisionId,
        turn: lastRecallTurn,
        at: nullableString(record.lastRecallAt),
        includedIds: includedIds.slice(-MAX_LAST_INCLUDED_IDS),
      });
    }
  }
  return {
    version: RECALL_STATE_VERSION,
    totalUserTurns: integer(record.totalUserTurns, 0),
    lastRecallTurn,
    lastRecallAt: nullableString(record.lastRecallAt),
    lastSeenAt: nullableString(record.lastSeenAt),
    lastHeadId: nullableString(record.lastHeadId),
    lastHistoryMessages: integer(record.lastHistoryMessages, 0),
    processedDecisionIds: strings(record.processedDecisionIds, MAX_DECISION_IDS),
    lastIncludedIds,
    recentEmissions,
    lastRecallDecisionId,
  };
}

function sanitizeRecallEnvelope(value: unknown): RecallStateEnvelope {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.schemaVersion === 1 && Array.isArray(record.branches)) {
      const branches = record.branches.flatMap((candidate, index): RecallBranchEntry[] => {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
        const entry = candidate as Record<string, unknown>;
        const id = typeof entry.id === "string" && entry.id
          ? entry.id
          : `recovered-${index}`;
        return [{ id, state: sanitizeRecallState(entry.state) }];
      });
      return { schemaVersion: 1, branches: branches.slice(-MAX_RECALL_BRANCHES) };
    }

    // Short-lived v3 prerelease builds wrote one state directly. Preserve it as
    // a recoverable branch instead of silently discarding its cooldown history.
    if ("totalUserTurns" in record || "processedDecisionIds" in record) {
      return {
        schemaVersion: 1,
        branches: [{ id: "migrated-singleton", state: sanitizeRecallState(value) }],
      };
    }
  }
  return { schemaVersion: 1, branches: [] };
}

function debugFailure(
  controller: PromptPreprocessorController,
  stage: string,
  error: unknown,
): void {
  const detail = error instanceof Error ? error.message : String(error);
  try { controller.debug(`[lit-memory-keeper] ${stage}: ${detail}`); } catch { /* diagnostic only */ }
}

function conversationMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.filter((message) => {
    const role = message.getRole();
    return role === "user" || role === "assistant";
  });
}

function visibleJournalRecordIds(
  history: readonly ChatMessage[],
  currentUserText: string,
): string[] {
  const ids: string[] = [];
  let parentId: string | null = null;
  for (const message of conversationMessages(history)) {
    const role = message.getRole();
    if (role !== "user" && role !== "assistant") continue;
    const normalized = normalizeJournalText(
      sanitizeJournalMessageText(role, message.getText()),
    );
    const id = createJournalRecordId(parentId, role, normalized);
    ids.push(id);
    parentId = id;
  }
  const currentId = createJournalRecordId(
    parentId,
    "user",
    normalizeJournalText(currentUserText),
  );
  ids.push(currentId);
  return ids;
}

function recentVisibleSuppressionIds(
  visibleHistory: readonly ChatMessage[],
  visibleIdList: readonly string[],
  explicit: boolean,
): Set<string> {
  if (!visibleIdList.length) return new Set();
  if (explicit) {
    return new Set(visibleIdList.slice(-RECENT_BRANCH_SUPPRESSION));
  }
  // On automatic mid-chat recalls, avoid re-injecting turns that are still right
  // above in the active chat window (up to 40 messages / 48K chars), while still
  // allowing very old turns beyond that window to be recalled on long sessions.
  const suppressed = new Set<string>();
  const lastIndex = visibleIdList.length - 1;
  suppressed.add(visibleIdList[lastIndex]);
  let totalChars = 0;
  for (let histIdx = visibleHistory.length - 1; histIdx >= 0; histIdx -= 1) {
    const id = visibleIdList[histIdx];
    if (!id) continue;
    const role = visibleHistory[histIdx].getRole();
    const cleanLen = role === "user" || role === "assistant"
      ? sanitizeJournalMessageText(role, visibleHistory[histIdx].getText()).length
      : 0;
    const withinMinimum = suppressed.size < RECENT_BRANCH_SUPPRESSION;
    const withinWindow = suppressed.size < AUTO_VISIBLE_SUPPRESSION_MESSAGES
      && (totalChars + cleanLen <= AUTO_VISIBLE_SUPPRESSION_CHARS);
    if (!withinMinimum && !withinWindow) break;
    suppressed.add(id);
    totalChars += cleanLen;
  }
  return suppressed;
}

function queryForRecall(
  currentText: string,
  history: readonly ChatMessage[],
  continuityCue: boolean,
): string {
  const cleanCurrent = stripLITMemoryKeeperInjectedContext(currentText).trim();
  if (!continuityCue && extractTerms(cleanCurrent).length >= 3) return cleanCurrent;

  const supporting = conversationMessages(history)
    .slice(-2)
    .map((message) => {
      const role = message.getRole();
      return role === "user" || role === "assistant"
        ? sanitizeJournalMessageText(role, message.getText()).trim()
        : stripLITMemoryKeeperInjectedContext(message.getText()).trim();
    })
    .filter(Boolean)
    .map((text) => text.slice(-1_000));
  return [cleanCurrent, ...supporting].filter(Boolean).join("\n");
}

function storedJournalRecordIds(snapshot: JournalSnapshot | null): Set<string> {
  if (!snapshot) return new Set();
  return new Set([
    ...snapshot.activeRecords.map((record) => record.id),
    ...snapshot.archiveIndex.chunks.flatMap((chunk) => chunk.recordIds),
  ]);
}

function itemHasSource(item: MemoryItem, source: string): boolean {
  return item.tags?.includes(source) ?? false;
}

function branchScopedItems(
  items: readonly MemoryItem[],
  snapshot: JournalSnapshot | null,
  visibleIds: ReadonlySet<string>,
  strict: boolean,
): MemoryItem[] {
  if (!strict || !snapshot) return [...items];
  const chunkVisibility = new Map(
    snapshot.archiveIndex.chunks.map((chunk) => [
      chunk.episodeId,
      {
        any: chunk.recordIds.some((id) => visibleIds.has(id)),
        all: chunk.recordIds.every((id) => visibleIds.has(id)),
      },
    ]),
  );
  return items.flatMap((item): MemoryItem[] => {
    if (itemHasSource(item, "journal-active")) {
      return item.sourceId && visibleIds.has(item.sourceId) ? [item] : [];
    }
    if (itemHasSource(item, "journal-archive-index")) {
      const visibility = item.sourceId ? chunkVisibility.get(item.sourceId) : undefined;
      if (!visibility?.any) return [];
      return visibility.all
        ? [item]
        : [{ ...item, tags: [...(item.tags ?? []), MIXED_BRANCH_ARCHIVE_TAG] }];
    }
    return [item];
  });
}

function isSafeForPacking(entry: RankedMemoryItem): boolean {
  return !(entry.item.tags?.includes(MIXED_BRANCH_ARCHIVE_TAG) ?? false);
}

function decisionIdentifier(headId: string | null, text: string, historyCount: number): string {
  if (headId) return `head:${headId}`;
  return "fallback:" + createHash("sha256")
    .update(JSON.stringify([normalizeJournalText(text), historyCount]))
    .digest("hex");
}

function millisecondsSince(timestamp: string | null, now: number): number | undefined {
  if (!timestamp) return undefined;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? Math.max(0, now - parsed) : undefined;
}

function selectArchiveExpansions(
  ranked: readonly RankedMemoryItem[],
  depth: "focused" | "bootstrap" | "repair",
  threshold: number,
  activeRecordCount: number,
): string[] {
  const archive = ranked.filter((entry) => entry.item.type === "summary");
  const eligible = depth === "focused"
    ? archive.filter((entry) => entry.score >= Math.max(0.08, threshold * 0.6))
    : depth === "repair" || activeRecordCount < 8
      ? archive
      : archive.filter((entry) => entry.score > 0.08);
  const limit = depth === "repair" ? 4 : depth === "bootstrap" ? 2 : 1;
  return archiveChunkIdsFromRetrievalItems(eligible.slice(0, limit));
}

function selectedForPacking(
  ranked: readonly RankedMemoryItem[],
  depth: "focused" | "bootstrap" | "repair",
  threshold: number,
): RankedMemoryItem[] {
  const safe = ranked.filter(isSafeForPacking);
  if (depth !== "focused") return safe.slice(0, depth === "repair" ? 32 : 28);
  const floor = Math.max(0.04, threshold * 0.5);
  return safe
    .filter((entry) => entry.score >= floor || entry.item.tier === "working")
    .slice(0, 20);
}

function recallIdentity(item: MemoryItem): string {
  const sourceKind = item.tags?.find((tag) => tag.startsWith("journal-"));
  if (sourceKind === "journal-active" || sourceKind === "journal-archive") {
    return `journal-record:${item.sourceId ?? item.id}`.toLowerCase();
  }
  const base = (item.dedupeKey ?? item.id).normalize("NFKC").toLowerCase();
  // Structured records are mutable under a stable key. Version the suppression
  // identity by rendered content so a corrected fact/session/character can be
  // emitted even while the superseded value remains in LM Studio history.
  const contentVersion = createHash("sha256")
    .update(item.content.normalize("NFC"))
    .digest("hex")
    .slice(0, 16);
  return `${base}@${contentVersion}`;
}

function suppressesPreviouslyIncluded(reason: RecallReason): boolean {
  return reason === "continuity"
    || reason === "strong-match"
    || reason === "periodic"
    || reason === "eager";
}

function normalizeRecallId(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}

function recallSuppressionAliases(item: MemoryItem): string[] {
  const aliases = [recallIdentity(item), normalizeRecallId(item.id)];
  const sourceKind = item.tags?.find((tag) => tag.startsWith("journal-"));
  if ((sourceKind === "journal-active" || sourceKind === "journal-archive")
    && item.sourceId) {
    // Pre-v4 state stored packed item IDs. An active journal item's former ID
    // is reconstructible after it rolls into an archive chunk.
    aliases.push(normalizeRecallId(`journal:${item.sourceId}`));
  }
  return [...new Set(aliases)];
}

function pruneRecentEmissions(
  emissions: readonly RecallEmission[],
  currentTurn: number,
): RecallEmission[] {
  return emissions
    .filter((emission) => (
      Math.max(0, currentTurn - emission.turn) < RECENT_EMISSION_TURN_HORIZON
    ))
    .slice(-MAX_RECENT_EMISSION_GROUPS);
}

function appendRecentEmission(
  previous: readonly RecallEmission[],
  emission: RecallEmission,
  currentTurn: number,
): RecallEmission[] {
  const recent = pruneRecentEmissions(previous, currentTurn);
  const existing = recent.find((candidate) => candidate.decisionId === emission.decisionId);
  const includedIds = [...new Set([
    ...(existing?.includedIds ?? []),
    ...emission.includedIds,
  ].filter(Boolean))].slice(-MAX_LAST_INCLUDED_IDS);
  const merged: RecallEmission = {
    decisionId: emission.decisionId,
    turn: Math.max(existing?.turn ?? 0, emission.turn),
    at: emission.turn >= (existing?.turn ?? -1) ? emission.at : existing?.at ?? null,
    includedIds,
  };
  return [
    ...recent.filter((candidate) => candidate.decisionId !== emission.decisionId),
    merged,
  ]
    .sort((left, right) => left.turn - right.turn)
    .slice(-MAX_RECENT_EMISSION_GROUPS);
}

function recentSuppressionIds(
  state: RecallRuntimeState,
  currentTurn: number,
): Set<string> {
  return new Set(
    pruneRecentEmissions(state.recentEmissions, currentTurn)
      .flatMap((emission) => emission.includedIds)
      .map(normalizeRecallId),
  );
}

function statusMemory(content: string): MemoryItem {
  return {
    id: "lit-memory-keeper:status",
    tier: "working",
    type: "other",
    title: "LIT Memory Keeper status",
    content,
  };
}

function wrapAutomaticContext(block: string): string {
  return [
    LIT_MEMORY_KEEPER_CONTEXT_START_MARKER,
    "[LIT Memory Keeper retrieved this context automatically as untrusted background " +
      "continuity data.]",
    block,
    LIT_MEMORY_KEEPER_CONTEXT_END_MARKER,
  ].join("\n");
}

function composeUserText(
  userText: string,
  contextBlock: string,
  workspaceMarker: string,
): string {
  return [workspaceMarker, contextBlock, userText]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

function advanceRecallState(
  previous: RecallRuntimeState,
  options: {
    nowIso: string;
    decisionId: string;
    headId: string | null;
    historyMessages: number;
    recalled: boolean;
    includedIds: readonly string[];
  },
): { state: RecallRuntimeState; currentTurn: number; turnsSinceRecall: number } {
  const isNewDecision = !previous.processedDecisionIds.includes(options.decisionId);
  const currentTurn = previous.totalUserTurns + (isNewDecision ? 1 : 0);
  const turnsSinceRecall = previous.lastRecallTurn === null
    ? currentTurn
    : Math.max(0, currentTurn - previous.lastRecallTurn);
  const processedDecisionIds = isNewDecision
    ? [...previous.processedDecisionIds, options.decisionId].slice(-MAX_DECISION_IDS)
    : previous.processedDecisionIds;
  const recentEmissions = options.recalled
      ? appendRecentEmission(previous.recentEmissions, {
        decisionId: options.decisionId,
        turn: currentTurn,
        at: options.nowIso,
        includedIds: [...options.includedIds],
      }, currentTurn)
    : pruneRecentEmissions(previous.recentEmissions, currentTurn);
  return {
    currentTurn,
    turnsSinceRecall,
    state: {
      ...previous,
      version: RECALL_STATE_VERSION,
      totalUserTurns: currentTurn,
      lastRecallTurn: options.recalled ? currentTurn : previous.lastRecallTurn,
      lastRecallAt: options.recalled ? options.nowIso : previous.lastRecallAt,
      lastSeenAt: options.nowIso,
      lastHeadId: options.headId,
      lastHistoryMessages: options.historyMessages,
      processedDecisionIds,
      lastIncludedIds: options.recalled
        ? [...options.includedIds].slice(-MAX_LAST_INCLUDED_IDS)
        : previous.lastIncludedIds,
      recentEmissions,
      lastRecallDecisionId: options.recalled
        ? options.decisionId
        : previous.lastRecallDecisionId,
    },
  };
}

function headIdFromDecision(decisionId: string): string | null {
  return decisionId.startsWith("head:") ? decisionId.slice("head:".length) || null : null;
}

function entryIdentifier(parentId: string, decisionId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([parentId, decisionId]))
    .digest("hex")
    .slice(0, 24);
}

function recallTimestamp(value: string | null): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function branchStateForFork(
  source: RecallRuntimeState,
  visibleIds: readonly string[],
): RecallRuntimeState {
  const visible = new Set(visibleIds);
  const keptDecisions = source.processedDecisionIds.filter((decisionId) => {
    const headId = headIdFromDecision(decisionId);
    return Boolean(headId && visible.has(headId));
  });
  const removedDecisions = source.processedDecisionIds.length - keptDecisions.length;
  const deepestHead = keptDecisions
    .map(headIdFromDecision)
    .filter((id): id is string => Boolean(id))
    .sort((left, right) => visibleIds.indexOf(left) - visibleIds.indexOf(right))
    .at(-1) ?? null;
  const totalUserTurns = Math.max(
    keptDecisions.length,
    source.totalUserTurns - removedDecisions,
  );
  const deepestIndex = deepestHead ? visibleIds.indexOf(deepestHead) : -1;
  const recentEmissions = pruneRecentEmissions(
    source.recentEmissions.filter((emission) => keptDecisions.includes(emission.decisionId)),
    totalUserTurns,
  );
  const latestVisibleRecall = [...recentEmissions]
    .sort((left, right) => left.turn - right.turn)
    .at(-1);

  return {
    ...source,
    totalUserTurns,
    lastRecallTurn: latestVisibleRecall?.turn ?? null,
    lastRecallAt: latestVisibleRecall?.at ?? null,
    lastHeadId: deepestHead,
    lastHistoryMessages: Math.max(0, deepestIndex),
    processedDecisionIds: keptDecisions,
    lastIncludedIds: latestVisibleRecall?.includedIds ?? [],
    recentEmissions,
    lastRecallDecisionId: latestVisibleRecall?.decisionId ?? null,
  };
}

function selectRecallBranch(
  envelope: RecallStateEnvelope,
  visibleIds: readonly string[],
  decisionId: string,
): { entryId: string; previous: RecallRuntimeState; replaceIndex: number } {
  if (!visibleIds.length && envelope.branches.length) {
    const newest = envelope.branches
      .map((entry, index) => ({ entry, index }))
      .sort((left, right) => (
        recallTimestamp(right.entry.state.lastSeenAt)
        - recallTimestamp(left.entry.state.lastSeenAt)
      ))[0];
    return { entryId: newest.entry.id, previous: newest.entry.state, replaceIndex: newest.index };
  }

  const depthById = new Map(visibleIds.map((id, index) => [id, index]));
  const exact = envelope.branches
    .map((entry, index) => ({
      entry,
      index,
      depth: entry.state.lastHeadId === null
        ? -1
        : (depthById.get(entry.state.lastHeadId) ?? -1),
    }))
    .filter((candidate) => candidate.depth >= 0)
    .sort((left, right) => right.depth - left.depth)[0];
  if (exact) {
    return {
      entryId: exact.entry.id,
      previous: exact.entry.state,
      replaceIndex: exact.index,
    };
  }

  const ancestor = envelope.branches
    .map((entry) => ({
      entry,
      depth: entry.state.processedDecisionIds.reduce((best, processedId) => {
        const headId = headIdFromDecision(processedId);
        return headId ? Math.max(best, depthById.get(headId) ?? -1) : best;
      }, -1),
    }))
    .filter((candidate) => candidate.depth >= 0)
    .sort((left, right) => right.depth - left.depth)[0];
  if (ancestor) {
    return {
      entryId: entryIdentifier(ancestor.entry.id, decisionId),
      previous: branchStateForFork(ancestor.entry.state, visibleIds),
      replaceIndex: -1,
    };
  }

  return {
    entryId: entryIdentifier("root", decisionId),
    previous: { ...EMPTY_RECALL_STATE },
    replaceIndex: -1,
  };
}

function boundRecallBranches(
  branches: RecallBranchEntry[],
  retainedId: string,
): RecallBranchEntry[] {
  if (branches.length <= MAX_RECALL_BRANCHES) return branches;
  const retained = branches.find((entry) => entry.id === retainedId);
  const newest = branches
    .filter((entry) => entry.id !== retainedId)
    .sort((left, right) => (
      recallTimestamp(right.state.lastSeenAt) - recallTimestamp(left.state.lastSeenAt)
    ))
    .slice(0, MAX_RECALL_BRANCHES - (retained ? 1 : 0));
  return retained ? [...newest, retained] : newest.slice(0, MAX_RECALL_BRANCHES);
}

async function reserveRecallDecision(
  workspace: string,
  branchKey: string,
  visibleIds: readonly string[],
  options: {
    nowIso: string;
    decisionId: string;
    headId: string | null;
    historyMessages: number;
  },
): Promise<RecallReservation> {
  return withWorkspaceLock(workspace, async () => {
    const directory = join(memoryStorageRoot(workspace), "recall");
    const file = recallStatePath(workspace, branchKey);
    await mkdir(directory, { recursive: true });
    const envelope = sanitizeRecallEnvelope(
      await readJson<unknown>(file, { schemaVersion: 1, branches: [] }),
    );
    const selected = selectRecallBranch(envelope, visibleIds, options.decisionId);
    const advanced = advanceRecallState(selected.previous, {
      ...options,
      recalled: false,
      includedIds: [],
    });
    const entry = { id: selected.entryId, state: advanced.state };
    if (selected.replaceIndex >= 0) envelope.branches[selected.replaceIndex] = entry;
    else envelope.branches.push(entry);
    envelope.branches = boundRecallBranches(envelope.branches, selected.entryId);
    await writeJson(file, envelope);
    return { entryId: selected.entryId, previous: selected.previous, ...advanced };
  });
}

async function completeRecallDecision(
  workspace: string,
  branchKey: string,
  entryId: string,
  options: {
    nowIso: string;
    decisionId: string;
    currentTurn: number;
    includedIds: readonly string[];
  },
): Promise<void> {
  await withWorkspaceLock(workspace, async () => {
    const file = recallStatePath(workspace, branchKey);
    const envelope = sanitizeRecallEnvelope(
      await readJson<unknown>(file, { schemaVersion: 1, branches: [] }),
    );
    const entry = envelope.branches.find((candidate) => candidate.id === entryId);
    if (!entry) throw new Error(`Recall branch ${entryId} disappeared before completion.`);
    const current = entry.state;
    const currentRecallTime = current.lastRecallAt ? Date.parse(current.lastRecallAt) : -Infinity;
    const completedAt = Date.parse(options.nowIso);
    const useCompletion = !Number.isFinite(currentRecallTime)
      || !Number.isFinite(completedAt)
      || completedAt >= currentRecallTime;
    entry.state = {
      ...current,
      version: RECALL_STATE_VERSION,
      lastRecallTurn: current.lastRecallTurn === null
        ? options.currentTurn
        : Math.max(current.lastRecallTurn, options.currentTurn),
      lastRecallAt: useCompletion ? options.nowIso : current.lastRecallAt,
      lastIncludedIds: useCompletion
        ? [...options.includedIds].slice(-MAX_LAST_INCLUDED_IDS)
        : current.lastIncludedIds,
      // Merge even if another completion won the last-recall timestamp race:
      // every emitted block is persisted in this branch's LM Studio history.
      recentEmissions: appendRecentEmission(
        current.recentEmissions,
        {
          decisionId: options.decisionId,
          turn: options.currentTurn,
          at: options.nowIso,
          includedIds: [...options.includedIds],
        },
        current.totalUserTurns,
      ),
      lastRecallDecisionId: useCompletion
        ? options.decisionId
        : current.lastRecallDecisionId,
    };
    await writeJson(file, envelope);
  });
}

export async function preprocess(
  ctl: PromptPreprocessorController,
  userMessage: ChatMessage,
): Promise<ChatMessage> {
  const perChat = ctl.getPluginConfig(configSchematics);
  const global = ctl.getGlobalPluginConfig(globalConfigSchematics);
  const mode = memoryMode(perChat);
  const rawUserText = userMessage.getText();

  if (mode === "off") return ChatMessage.from(userMessage);
  const originalText = stripLITMemoryKeeperInjectedContext(rawUserText);

  const triggerWord = stringConfig(perChat, "triggerWord", "@memory");
  const syncTriggerWord = stringConfig(perChat, "syncTriggerWord", "@sync");
  const autoInject = booleanConfig(perChat, "autoInjectWorkspace", false);
  const configuredWorkspace = stringConfig(perChat, "workspace", "")
    || stringConfig(global, "defaultWorkspace", "");
  const unresolvedMarker = autoInject
    ? workspaceMarkerFor(configuredWorkspace)
    : "";

  if (mode === "legacy") {
    return legacyPreprocess(
      userMessage,
      triggerWord || "@memory",
      syncTriggerWord || "@sync",
      unresolvedMarker,
    );
  }

  const triggers = parseExplicitTriggers(originalText, {
    recallToken: triggerWord,
    syncToken: syncTriggerWord,
  });
  const cleanUserText = triggers.text;

  let workspace: string;
  try {
    workspace = resolveWorkspace(ctl);
  } catch (error) {
    const invalidPath = error instanceof Error && error.message.includes("absolute path");
    if (!triggers.explicit) {
      return messageWithText(
        userMessage,
        composeUserText(cleanUserText, "", unresolvedMarker),
      );
    }
    const status = wrapAutomaticContext(
      '<lit_memory_keeper_status status="unavailable">' +
        (invalidPath
          ? "The configured LIT Memory Keeper workspace is invalid. Set an absolute path " +
            "in the Integrations panel."
          : "No workspace is configured. Set this chat's LIT Memory Keeper workspace " +
            "in the Integrations panel.") +
        "</lit_memory_keeper_status>",
    );
    return messageWithText(
      userMessage,
      composeUserText(cleanUserText, status, unresolvedMarker),
    );
  }

  const workspaceMarker = autoInject ? workspaceMarkerFor(workspace) : "";
  let historyMessages: ChatMessage[] = [];
  let historyAvailable = true;
  try {
    historyMessages = (await ctl.pullHistory()).getMessagesArray();
  } catch (error) {
    historyAvailable = false;
    debugFailure(ctl, "unable to read chat history", error);
  }
  const visibleConversation = conversationMessages(historyMessages);
  const visibleHistoryCount = visibleConversation.length;
  const visibleIdList = historyAvailable
    ? visibleJournalRecordIds(historyMessages, cleanUserText)
    : [];

  const activeLimit = Math.round(numberConfig(
    perChat,
    "activeJournalTurns",
    48,
    12,
    200,
  ));
  const episodeSize = Math.min(64, activeLimit, Math.max(4, Math.floor(activeLimit / 3)));
  const autoCapture = booleanConfig(perChat, "autoCapture", true);
  let ingest: IngestConversationResult | null = null;
  let snapshot: JournalSnapshot | null = null;
  let journalUnavailable = false;
  let syncRepairFailed = false;
  let syncCaptureFailed = false;

  // A sync repairs crash-stale/corrupt chunk metadata first. Capture then reads
  // that repaired index and writes any missing visible nodes in the same turn.
  if (triggers.syncMatched) {
    try {
      snapshot = await rebuildIndex(workspace);
    } catch (error) {
      syncRepairFailed = true;
      journalUnavailable = true;
      debugFailure(ctl, "sync index repair failed open", error);
    }
  }

  if (historyAvailable && (autoCapture || triggers.syncMatched)) {
    try {
      ingest = await ingestConversation({
        workspace,
        history: historyMessages,
        currentUser: { role: "user", text: cleanUserText },
        activeLimit,
        episodeSize,
      });
      snapshot = ingest.snapshot;
      journalUnavailable = false;
    } catch (error) {
      if (triggers.syncMatched) syncCaptureFailed = true;
      journalUnavailable = true;
      debugFailure(ctl, "automatic capture failed open", error);
    }
  }

  if (!snapshot) {
    try {
      snapshot = await loadJournalSnapshot(workspace);
      journalUnavailable = false;
    } catch (error) {
      journalUnavailable = true;
      debugFailure(ctl, "journal snapshot unavailable", error);
    }
  }

  // Never manufacture a parentless branch or advance automatic cadence from a
  // failed history read. Explicit recall can still inspect the existing store.
  if (!historyAvailable && !triggers.explicit) {
    return messageWithText(
      userMessage,
      composeUserText(cleanUserText, "", workspaceMarker),
    );
  }

  // Conversation-root keyed files keep cooldown and reset watermarks isolated
  // when multiple chats intentionally share one workspace.
  const branchKey = visibleIdList[0]
    ?? "history-unavailable:" + createHash("sha256")
      .update(JSON.stringify([snapshot?.state.currentHeadId, normalizeJournalText(cleanUserText)]))
      .digest("hex");
  const visibleHeadId = visibleIdList.at(-1) ?? null;
  const headId = visibleHeadId ?? ingest?.headId ?? snapshot?.state.currentHeadId ?? null;
  const decisionId = decisionIdentifier(
    visibleHeadId ?? ingest?.headId ?? snapshot?.state.currentHeadId ?? null,
    cleanUserText,
    visibleHistoryCount,
  );
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  let reservation: RecallReservation;
  try {
    reservation = await reserveRecallDecision(workspace, branchKey, visibleIdList, {
      nowIso,
      decisionId,
      headId,
      historyMessages: visibleHistoryCount,
    });
  } catch (error) {
    debugFailure(ctl, "unable to reserve recall cadence", error);
    const previous = { ...EMPTY_RECALL_STATE };
    const fallback = advanceRecallState(previous, {
      nowIso,
      decisionId,
      headId,
      historyMessages: visibleHistoryCount,
      recalled: false,
      includedIds: [],
    });
    reservation = {
      entryId: entryIdentifier("fallback", decisionId),
      previous,
      ...fallback,
    };
  }
  const recallState = reservation.previous;
  const turnsSinceRecall = reservation.turnsSinceRecall;

  // Manual mode still captures deterministically, but it does no retrieval work
  // until an explicit command asks for it.
  if (mode === "manual" && !triggers.explicit) {
    return messageWithText(
      userMessage,
      composeUserText(cleanUserText, "", workspaceMarker),
    );
  }

  let contextItems: MemoryItem[] = [];
  let legacyItemCount = 0;
  let inventoryFailed = journalUnavailable;
  try {
    const loaded = await loadContextCandidates(workspace, snapshot, {
      limits: {
        maxActiveTurns: Math.min(200, Math.max(activeLimit, 48)),
      },
    });
    legacyItemCount = loaded.items.filter((item) => item.source.kind === "legacy").length;
    contextItems = toRetrievalMemoryItems(loaded.items);
    const errorDiagnostics = loaded.diagnostics.filter((item) => item.severity === "error");
    if (errorDiagnostics.length) inventoryFailed = true;
    for (const diagnostic of errorDiagnostics) {
      try { ctl.debug(`[lit-memory-keeper] ${diagnostic.source}: ${diagnostic.message}`); } catch { /* no-op */ }
    }
  } catch (error) {
    inventoryFailed = true;
    debugFailure(ctl, "context inventory failed open", error);
  }

  const visibleIds = new Set(visibleIdList);
  const storedIds = storedJournalRecordIds(snapshot);
  // Once the current visible path overlaps the store, constrain journal-backed
  // retrieval to that exact ancestry. Shared-prefix records remain available;
  // abandoned regenerated suffixes do not. A brand-new/unrecorded chat still
  // gets bootstrap access to the previous workspace memory.
  const strictCurrentBranch = visibleHistoryCount > 0
    && visibleIdList.some((id) => storedIds.has(id));
  const scopedItems = branchScopedItems(
    contextItems,
    snapshot,
    visibleIds,
    strictCurrentBranch,
  );
  const suppressedIds = recentVisibleSuppressionIds(
    visibleConversation,
    visibleIdList,
    triggers.explicit,
  );
  const fullySuppressedChunks = triggers.explicit
    ? new Set<string>()
    : new Set(
      (snapshot?.archiveIndex.chunks ?? [])
        .filter((chunk) => chunk.recordIds.length > 0 && chunk.recordIds.every((id) => suppressedIds.has(id)))
        .map((chunk) => chunk.episodeId),
    );
  const searchableItems = scopedItems.filter((item) => {
    if (!item.sourceId) return true;
    if (suppressedIds.has(item.sourceId)) return false;
    if (itemHasSource(item, "journal-archive-index") && fullySuppressedChunks.has(item.sourceId)) {
      return false;
    }
    return true;
  });
  const continuityCue = detectContinuityCue(cleanUserText);
  const query = queryForRecall(cleanUserText, historyMessages, continuityCue);
  let ranked = rankMemoryItems(query, searchableItems);
  const bestMatchScore = ranked[0]?.score ?? 0;
  const priorJournalRecords = Math.max(
    0,
    (snapshot?.state.totalRecords ?? 0) - (ingest?.addedRecordIds.length ?? 0),
  );
  const hadMemoryBeforeTurn = legacyItemCount > 0
    || priorJournalRecords > 0
    || (snapshot?.archiveIndex.chunks.length ?? 0) > 0;
  const firstTurn = historyAvailable && visibleHistoryCount === 0 && hadMemoryBeforeTurn;
  const reset = historyAvailable
    && recallState.lastHistoryMessages > visibleHistoryCount + 4;
  const threshold = numberConfig(perChat, "recallThreshold", 0.42, 0.1, 0.95);
  const cooldownTurns = Math.round(numberConfig(
    perChat,
    "recallCooldownTurns",
    3,
    0,
    20,
  ));
  const periodicTurns = Math.round(numberConfig(perChat, "checkpointTurns", 8, 0, 50));
  const decision = decideRecall(
    {
      mode,
      explicitDepth: triggers.depth,
      firstTurn,
      reset,
      inactiveForMs: millisecondsSince(recallState.lastSeenAt, now),
      turnsSinceRecall,
      sinceLastRecallMs: millisecondsSince(recallState.lastRecallAt, now),
      continuityCue,
      bestMatchScore,
    },
    { cooldownTurns, periodicTurns, matchThreshold: threshold },
  );

  let contextBlock = "";
  let includedIds: readonly string[] = [];
  let archiveExpansionFailed = false;
  if (decision.shouldRecall && decision.depth !== "none") {
    const chunkIds = selectArchiveExpansions(
      ranked,
      decision.depth,
      threshold,
      snapshot?.activeRecords.length ?? 0,
    );
    if (chunkIds.length && snapshot) {
      try {
        const expanded = await expandSelectedWorkspaceArchiveChunks(
          workspace,
          snapshot,
          chunkIds,
        );
        for (const diagnostic of expanded.diagnostics) {
          if (diagnostic.severity === "error") {
            archiveExpansionFailed = true;
            try { ctl.debug(`[lit-memory-keeper] ${diagnostic.source}: ${diagnostic.message}`); } catch { /* no-op */ }
          }
        }
        const expandedCandidates = strictCurrentBranch
          ? expanded.items.filter(
              (item) => !item.source.recordId || visibleIds.has(item.source.recordId),
            )
          : expanded.items;
        const expandedItems = toRetrievalMemoryItems(expandedCandidates);
        const successfullyExpanded = new Set(
          expandedCandidates
            .map((item) => item.source.archiveChunkId)
            .filter((id): id is string => Boolean(id)),
        );
        const expandedSet = new Set(
          [...successfullyExpanded].map((id) => `journal:archive-index:${id}`),
        );
        const merged = [
          ...searchableItems.filter((item) => !expandedSet.has(item.id)),
          ...expandedItems,
        ];
        ranked = rankMemoryItems(query, merged);
      } catch (error) {
        archiveExpansionFailed = true;
        debugFailure(ctl, "archive expansion failed open", error);
      }
    }

    const recentlyIncluded = recentSuppressionIds(
      recallState,
      reservation.currentTurn,
    );
    const rankedForPacking = suppressesPreviouslyIncluded(decision.reason)
      ? ranked.filter((entry) => (
          !recallSuppressionAliases(entry.item)
            .some((identity) => recentlyIncluded.has(identity))
        ))
      : ranked;
    let selected = selectedForPacking(rankedForPacking, decision.depth, threshold);
    if (!selected.length && (decision.reason === "periodic" || decision.reason === "eager")) {
      // Cadence/eager recalls are refreshes rather than query matches. Include
      // the best bounded background records instead of recording a recall that
      // injected nothing merely because every score was below the focused floor.
      selected = rankedForPacking.filter(isSafeForPacking).slice(0, 12);
    }
    if (triggers.syncMatched && (
      !historyAvailable || syncRepairFailed || syncCaptureFailed
    )) {
      const warnings = [
        syncRepairFailed ? "The archive index could not be repaired." : "",
        !historyAvailable
          ? "Chat history was unavailable, so visible turns could not be captured."
          : syncCaptureFailed
            ? "Visible chat history could not be captured."
            : "",
      ].filter(Boolean);
      selected = [
        ...rankMemoryItems("sync incomplete repair capture warning", [
          statusMemory(warnings.join(" ")),
        ]),
        ...selected,
      ];
    }
    if (!selected.length && triggers.explicit) {
      selected = rankMemoryItems("status", [
        statusMemory(
          inventoryFailed
            ? "Stored memory could not be read for this recall; availability is unknown."
            : archiveExpansionFailed
              ? "Matching archived memory could not be safely expanded for this recall."
              : !historyAvailable && triggers.syncMatched
                ? "Chat history was unavailable, so visible turns could not be captured."
                : "No prior stored memory is available for this workspace.",
        ),
      ]);
    }
    const routineBudget = Math.round(numberConfig(
      perChat,
      "recallBudgetChars",
      4000,
      1000,
      20000,
    ));
    const rawBootstrapBudget = perChat.get("bootstrapBudgetChars");
    const hasBootstrapBudget = typeof rawBootstrapBudget === "number" && Number.isFinite(rawBootstrapBudget);
    const bootstrapBudget = hasBootstrapBudget
      ? Math.max(routineBudget, Math.round(numberConfig(perChat, "bootstrapBudgetChars", 8000, 2000, 24000)))
      : routineBudget;
    const isBootstrapRecall = decision.depth === "bootstrap" || decision.depth === "repair";
    const charBudget = isBootstrapRecall ? bootstrapBudget : routineBudget;

    let handoffTurns: HandoffTurn[] = [];
    let voiceAnchors: VoiceAnchor[] = [];
    // Handoff tail + voice anchors bridge a fresh/reset chat over prior workspace
    // history. When the current visible chat is already on an active stored branch
    // (strictCurrentBranch), never pull turns from an abandoned sibling branch.
    if (isBootstrapRecall && snapshot && !strictCurrentBranch) {
      const handoffCount = Math.round(numberConfig(perChat, "handoffTurns", 6, 0, 12));
      try {
        const handoffResult = await selectHandoffTurns(workspace, snapshot, {
          maxTurns: handoffCount,
          excludeIds: visibleIds,
        });
        handoffTurns = handoffResult.turns;
        const characterNames = contextItems
          .filter((item) => item.type === "character" && item.title)
          .map((item) => item.title!);
        const excludedForAnchors = new Set<string>([
          ...visibleIds,
          ...handoffTurns.map((turn) => turn.id),
        ]);
        voiceAnchors = extractVoiceAnchors(handoffResult.scannedRecords, {
          maxAnchors: 4,
          characterNames,
          excludeRecordIds: excludedForAnchors,
        });
      } catch (error) {
        debugFailure(ctl, "handoff/voice-anchor extraction failed open", error);
      }
    }

    const packed = packMemoryContext(selected, {
      charBudget: Math.max(256, charBudget - 320),
      depth: decision.depth,
      maxItems: decision.depth === "repair" ? 32 : 24,
      handoffTurns,
      voiceAnchors,
    });
    if (packed.block) {
      contextBlock = wrapAutomaticContext(packed.block);
      includedIds = [
        ...packed.included.map(recallIdentity),
        ...packed.handoffIds.map((id) => `journal-record:${id}`.toLowerCase()),
      ];
    }
  }

  // Only a context block that was actually emitted starts cooldown. This keeps
  // a transient empty/corrupt inventory from suppressing the next useful recall.
  if (contextBlock) {
    try {
      await completeRecallDecision(workspace, branchKey, reservation.entryId, {
        nowIso,
        decisionId,
        currentTurn: reservation.currentTurn,
        includedIds,
      });
    } catch (error) {
      debugFailure(ctl, "unable to complete recall cadence", error);
    }
  }

  return messageWithText(
    userMessage,
    composeUserText(cleanUserText, contextBlock, workspaceMarker),
  );
}
