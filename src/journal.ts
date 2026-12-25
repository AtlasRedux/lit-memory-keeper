// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import { createHash, randomBytes } from "crypto";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  unlink,
} from "fs/promises";
import { basename, dirname, join, resolve } from "path";
import { memoryStorageRoot } from "./branding.js";

/**
 * Canonical delimiters for context inserted by LIT Memory Keeper.  The journal
 * strips these blocks before storing or hashing a message so retrieved memory
 * can never recursively become conversation history.
 */
export const LIT_MEMORY_KEEPER_CONTEXT_START_MARKER =
  "<!-- lit-memory-keeper:context:start -->";
export const LIT_MEMORY_KEEPER_CONTEXT_END_MARKER =
  "<!-- lit-memory-keeper:context:end -->";

/** Prefix used by the legacy always-on workspace marker. */
export const LIT_MEMORY_KEEPER_WORKSPACE_MARKER_PREFIX =
  "[lit-memory-keeper workspace:";

export const JOURNAL_SCHEMA_VERSION = 1 as const;
export const DEFAULT_ACTIVE_LIMIT = 120;
export const DEFAULT_EPISODE_SIZE = 40;
export const MAX_BRANCH_HEADS = 128;

const RECORD_ID_PREFIX = "msg_";
const EPISODE_ID_PREFIX = "episode_";

export type JournalRole = "user" | "assistant";

export interface JournalTextMessageInput {
  role: string;
  text: string;
  timestamp?: string;
}

export interface JournalContentMessageInput {
  role: string;
  content: string;
  timestamp?: string;
}

/** Structurally accepts an LM Studio ChatMessage without importing the SDK. */
export interface JournalMethodMessageInput {
  getRole(): string;
  getText(): string;
  timestamp?: string;
}

export type JournalMessageInput =
  | JournalTextMessageInput
  | JournalContentMessageInput
  | JournalMethodMessageInput;

export interface JournalRecord {
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  id: string;
  parentId: string | null;
  role: JournalRole;
  /** Original message text after plugin-owned injected blocks are removed. */
  text: string;
  /** Canonical text used to derive the content-addressed ID. */
  normalizedText: string;
  /** Depth in the captured user/assistant DAG, starting at zero. */
  depth: number;
  /** When this record was first observed by this workspace. */
  capturedAt: string;
  /** Optional timestamp supplied by the caller for the source message. */
  sourceTimestamp?: string;
}

export interface ArchiveChunk {
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  episodeId: string;
  createdAt: string;
  records: JournalRecord[];
}

export interface ArchiveChunkMetadata {
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  episodeId: string;
  file: string;
  createdAt: string;
  recordCount: number;
  recordIds: string[];
  firstRecordId: string;
  lastRecordId: string;
  rootParentIds: string[];
  headIds: string[];
  minDepth: number;
  maxDepth: number;
  firstCapturedAt: string;
  lastCapturedAt: string;
  roleCounts: Record<JournalRole, number>;
  keywords: string[];
  preview: string;
}

export interface ArchiveIndex {
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  updatedAt: string | null;
  chunks: ArchiveChunkMetadata[];
}

export interface JournalState {
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  createdAt: string | null;
  updatedAt: string | null;
  lastIngestedAt: string | null;
  /** Head of the most recently ingested visible conversation branch. */
  currentHeadId: string | null;
  /** Latest observed heads. Divergent histories retain distinct heads. */
  branchHeads: string[];
  activeLimit: number;
  episodeSize: number;
  totalRecords: number;
  activeRecords: number;
  archivedRecords: number;
  archivedChunks: number;
}

export interface JournalPaths {
  workspace: string;
  root: string;
  state: string;
  journalDirectory: string;
  active: string;
  chunksDirectory: string;
  index: string;
  chunk(episodeId: string): string;
}

export interface JournalSnapshot {
  paths: JournalPaths;
  state: JournalState;
  activeRecords: JournalRecord[];
  archiveIndex: ArchiveIndex;
}

export interface JournalIngestOptions {
  activeLimit?: number;
  episodeSize?: number;
}

export interface IngestConversationRequest extends JournalIngestOptions {
  workspace: string;
  /** Full visible history. System and tool messages are ignored. */
  history: readonly JournalMessageInput[];
  /** Current user text, which prompt preprocessors do not include in history. */
  currentUser?: string | JournalMessageInput | null;
}

export interface IngestConversationResult {
  snapshot: JournalSnapshot;
  headId: string | null;
  addedRecordIds: string[];
  archivedEpisodeIds: string[];
}

interface ParsedInputMessage {
  role: JournalRole;
  text: string;
  sourceTimestamp?: string;
}

const mutationQueues = new Map<string, Promise<unknown>>();

const KEYWORD_STOP_WORDS = new Set([
  "about", "after", "again", "also", "and", "are", "because", "been",
  "before", "being", "between", "both", "but", "can", "could", "did",
  "does", "doing", "each", "for", "from", "had", "has", "have", "her",
  "here", "hers", "him", "his", "how", "into", "its", "just", "may",
  "might", "more", "most", "not", "now", "off", "only", "other", "our",
  "out", "over", "same", "she", "should", "some", "than", "that", "the",
  "their", "them", "then", "there", "these", "they", "this", "those",
  "through", "too", "under", "very", "was", "were", "what", "when",
  "where", "which", "while", "who", "why", "will", "with", "would",
  "you", "your",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CANONICAL_CONTEXT_PATTERN = new RegExp(
  `${escapeRegExp(LIT_MEMORY_KEEPER_CONTEXT_START_MARKER)}[\\s\\S]*?` +
    `${escapeRegExp(LIT_MEMORY_KEEPER_CONTEXT_END_MARKER)}(?:\\r?\\n)?`,
  "gi",
);

const COMPATIBLE_CONTEXT_PATTERNS = [
  /\[(?:lit-)?memory-keeper\s+context\][\s\S]*?\[\/(?:lit-)?memory-keeper\s+context\](?:\r?\n)?/gi,
  /<(?:lit-)?memory-keeper-context\b[^>]*>[\s\S]*?<\/(?:lit-)?memory-keeper-context>(?:\r?\n)?/gi,
  /<!--\s*(?:lit-)?memory-keeper:context:start\s*-->[\s\S]*?<!--\s*(?:lit-)?memory-keeper:context:end\s*-->(?:\r?\n)?/gi,
];

const WORKSPACE_MARKER_PATTERN =
  /^[\t ]*\[(?:lit-)?memory-keeper\s+workspace:[^\]\r\n]*\][\t ]*(?:\r?\n)?/gim;

const LMSTUDIO_SYNTHETIC_REASONING_PAIR_PATTERN =
  /__LM_STUDIO_INTERNAL_[\w-]*REASONING_START_[\w-]+__[\s\S]*?__LM_STUDIO_INTERNAL_[\w-]*REASONING_END_[\w-]+__[\t ]*(?:\r?\n)?/gi;

const LMSTUDIO_SYNTHETIC_REASONING_END_PATTERN =
  /__LM_STUDIO_INTERNAL_[\w-]*REASONING_END_[\w-]+__/gi;

const GEMMA_THOUGHT_CHANNEL_PATTERN =
  /<\|channel>thought[\s\S]*?<channel\|>[\t ]*(?:\r?\n)?/gi;

const XML_REASONING_PAIR_PATTERNS = [
  /<think\b[^>]*>[\s\S]*?<\/think>[\t ]*(?:\r?\n)?/gi,
  /<thought\b[^>]*>[\s\S]*?<\/thought>[\t ]*(?:\r?\n)?/gi,
  /<reasoning\b[^>]*>[\s\S]*?<\/reasoning>[\t ]*(?:\r?\n)?/gi,
];

/**
 * Strip model thinking/reasoning blocks from assistant messages so internal
 * scratchpads are never stored in the journal or re-injected into recall blocks.
 * Handles LM Studio 0.4+ synthetic reasoning markers, Gemma 4 thought channels,
 * and standard XML <think>/<thought>/<reasoning> tags.
 */
export function stripAssistantReasoning(input: string): string {
  let output = String(input ?? "");
  if (!output) return output;

  // 1. Explicit synthetic START..END pairs.
  output = output.replace(LMSTUDIO_SYNTHETIC_REASONING_PAIR_PATTERN, "");

  // 2. Standalone LM Studio synthetic END marker (LM Studio 0.4+ puts parsed
  // reasoning before the END marker and visible prose after it).
  let lastSyntheticEnd = -1;
  for (const match of output.matchAll(LMSTUDIO_SYNTHETIC_REASONING_END_PATTERN)) {
    if (match.index !== undefined) {
      lastSyntheticEnd = match.index + match[0].length;
    }
  }
  if (lastSyntheticEnd !== -1) {
    const afterMarker = output.slice(lastSyntheticEnd).trimStart();
    if (afterMarker.length > 0) {
      output = afterMarker;
    } else {
      output = output.replace(LMSTUDIO_SYNTHETIC_REASONING_END_PATTERN, "").trim();
    }
  }

  // 3. Gemma 4 raw thought channel blocks.
  output = output.replace(GEMMA_THOUGHT_CHANNEL_PATTERN, "");

  // 4. Standard XML reasoning tags (<think>, <thought>, <reasoning>).
  for (const pattern of XML_REASONING_PAIR_PATTERNS) {
    output = output.replace(pattern, "");
  }

  // 5. Dangling closing </think> when the opening tag lived in the prompt template.
  const loneCloseMatch = /<\/think>/i.exec(output);
  if (loneCloseMatch && !/<think\b/i.test(output)) {
    const afterClose = output.slice(loneCloseMatch.index + loneCloseMatch[0].length).trimStart();
    if (afterClose.length > 0) {
      output = afterClose;
    }
  }

  return output.replace(/^(?:[\t ]*\r?\n)+/, "").replace(/^[\t ]+/, "");
}

/**
 * Clean a conversation message before journaling or recall: strips plugin
 * context decorations for all roles, and strips internal reasoning blocks
 * from assistant messages.
 */
export function sanitizeJournalMessageText(role: JournalRole, input: string): string {
  const withoutContext = stripLITMemoryKeeperInjectedContext(input);
  return role === "assistant" ? stripAssistantReasoning(withoutContext) : withoutContext;
}

/**
 * Remove all known LIT Memory Keeper-owned prompt decorations while preserving the
 * user's own text. Canonical markers are exported so injectors and the journal
 * can share one protocol.
 */
export function stripLITMemoryKeeperInjectedContext(input: string): string {
  let output = String(input ?? "");
  const original = output;

  output = output.replace(CANONICAL_CONTEXT_PATTERN, "");
  for (const pattern of COMPATIBLE_CONTEXT_PATTERNS) {
    output = output.replace(pattern, "");
  }
  output = output.replace(WORKSPACE_MARKER_PATTERN, "");

  // Prompt prefixes normally leave one or more blank lines behind. Remove
  // only those introduced at the beginning; interior user formatting remains.
  if (output !== original) {
    output = output.replace(/^(?:[\t ]*\r?\n)+/, "");
  }
  return output;
}

/**
 * Canonicalize text for hashing without flattening meaningful paragraph or
 * code formatting.
 */
export function normalizeJournalText(input: string): string {
  return stripLITMemoryKeeperInjectedContext(input)
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .normalize("NFC")
    .split("\n")
    .map((line) => line.replace(/[\t ]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Derive a deterministic DAG node ID from its parent, role, and text. */
export function createJournalRecordId(
  parentId: string | null,
  role: JournalRole,
  normalizedText: string,
): string {
  const canonical = JSON.stringify([
    // Storage-format namespace stays stable so branding cannot duplicate old turns.
    `memory-keeper-journal-v${JOURNAL_SCHEMA_VERSION}`,
    parentId,
    role,
    normalizedText,
  ]);
  return RECORD_ID_PREFIX + createHash("sha256").update(canonical).digest("hex");
}

/** Resolve only the new journal namespace; legacy workspace files are unused. */
export function getJournalPaths(workspace: string): JournalPaths {
  if (typeof workspace !== "string" || !workspace.trim()) {
    throw new Error("Journal workspace must be a non-empty path.");
  }
  const resolvedWorkspace = resolve(workspace.trim());
  const root = memoryStorageRoot(resolvedWorkspace);
  const journalDirectory = join(root, "journal");
  const chunksDirectory = join(root, "chunks");
  return {
    workspace: resolvedWorkspace,
    root,
    state: join(root, "state.json"),
    journalDirectory,
    active: join(journalDirectory, "active.jsonl"),
    chunksDirectory,
    index: join(chunksDirectory, "index.json"),
    chunk: (episodeId: string) => {
      assertEpisodeId(episodeId);
      return join(chunksDirectory, `${episodeId}.json`);
    },
  };
}

function queueKey(paths: JournalPaths): string {
  return process.platform === "win32" ? paths.root.toLowerCase() : paths.root;
}

function enqueueWorkspaceOperation<T>(
  paths: JournalPaths,
  operation: () => Promise<T>,
): Promise<T> {
  const key = queueKey(paths);
  const previous = mutationQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  mutationQueues.set(key, current);

  return current.finally(() => {
    if (mutationQueues.get(key) === current) mutationQueues.delete(key);
  });
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}

async function ensureJournalDirectories(paths: JournalPaths): Promise<void> {
  await Promise.all([
    mkdir(paths.journalDirectory, { recursive: true }),
    mkdir(paths.chunksDirectory, { recursive: true }),
  ]);
}

async function readTextIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return null;
    throw new Error(`Unable to read journal file ${path}: ${String(error)}`);
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${Date.now()}.` +
      `${randomBytes(8).toString("hex")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | null = null;

  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporaryPath, path);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Preserve the original failure.
      }
    }
    try {
      await unlink(temporaryPath);
    } catch (cleanupError) {
      if (!isNodeError(cleanupError) || cleanupError.code !== "ENOENT") {
        // The original write error remains the actionable failure.
      }
    }
    throw new Error(`Unable to atomically write journal file ${path}: ${String(error)}`);
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeActiveRecords(
  path: string,
  records: readonly JournalRecord[],
): Promise<void> {
  const content = records.length
    ? `${records.map((record) => JSON.stringify(record)).join("\n")}\n`
    : "";
  await writeAtomic(path, content);
}

function parseJson(path: string, text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`Corrupt JSON in journal file ${path}: ${String(error)}`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") throw new Error(`${label} must be a string.`);
}

function assertNullableString(
  value: unknown,
  label: string,
): asserts value is string | null {
  if (value !== null && typeof value !== "string") {
    throw new Error(`${label} must be a string or null.`);
  }
}

function assertStringArray(
  value: unknown,
  label: string,
): asserts value is string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be a string array.`);
  }
}

function assertJournalRole(value: unknown, label: string): asserts value is JournalRole {
  if (value !== "user" && value !== "assistant") {
    throw new Error(`${label} must be \"user\" or \"assistant\".`);
  }
}

function assertRecord(value: unknown, location: string): asserts value is JournalRecord {
  if (!isObject(value)) throw new Error(`Invalid journal record at ${location}.`);
  if (value.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported journal record version at ${location}.`);
  }
  assertString(value.id, `${location}.id`);
  assertNullableString(value.parentId, `${location}.parentId`);
  assertJournalRole(value.role, `${location}.role`);
  assertString(value.text, `${location}.text`);
  assertString(value.normalizedText, `${location}.normalizedText`);
  assertString(value.capturedAt, `${location}.capturedAt`);
  if (value.sourceTimestamp !== undefined) {
    assertString(value.sourceTimestamp, `${location}.sourceTimestamp`);
  }
  if (!Number.isInteger(value.depth) || Number(value.depth) < 0) {
    throw new Error(`${location}.depth must be a non-negative integer.`);
  }

  const normalized = normalizeJournalText(value.text);
  if (normalized !== value.normalizedText) {
    throw new Error(`Journal record normalization mismatch at ${location}.`);
  }
  const expectedId = createJournalRecordId(
    value.parentId,
    value.role,
    value.normalizedText,
  );
  if (value.id !== expectedId) {
    throw new Error(`Journal record content hash mismatch at ${location}.`);
  }
}

async function readActiveRecords(path: string): Promise<JournalRecord[]> {
  const text = await readTextIfPresent(path);
  if (text === null || !text.trim()) return [];

  const records: JournalRecord[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const location = `${path}:${index + 1}`;
    const parsed = parseJson(location, line);
    assertRecord(parsed, location);
    if (seen.has(parsed.id)) {
      throw new Error(`Duplicate journal record ${parsed.id} in ${path}.`);
    }
    seen.add(parsed.id);
    records.push(parsed);
  }
  return records;
}

function emptyIndex(): ArchiveIndex {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    updatedAt: null,
    chunks: [],
  };
}

function assertMetadata(
  value: unknown,
  location: string,
): asserts value is ArchiveChunkMetadata {
  if (!isObject(value)) throw new Error(`Invalid archive metadata at ${location}.`);
  if (value.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported archive metadata version at ${location}.`);
  }
  assertEpisodeId(value.episodeId);
  assertString(value.file, `${location}.file`);
  if (value.file !== `${value.episodeId}.json`) {
    throw new Error(`Unsafe archive filename at ${location}.`);
  }
  assertString(value.createdAt, `${location}.createdAt`);
  assertString(value.firstRecordId, `${location}.firstRecordId`);
  assertString(value.lastRecordId, `${location}.lastRecordId`);
  assertString(value.firstCapturedAt, `${location}.firstCapturedAt`);
  assertString(value.lastCapturedAt, `${location}.lastCapturedAt`);
  assertString(value.preview, `${location}.preview`);
  if (!Number.isInteger(value.recordCount) || Number(value.recordCount) < 1) {
    throw new Error(`${location}.recordCount must be a positive integer.`);
  }
  if (!Number.isInteger(value.minDepth) || !Number.isInteger(value.maxDepth)) {
    throw new Error(`${location} has invalid depth metadata.`);
  }
  assertStringArray(value.recordIds, `${location}.recordIds`);
  assertStringArray(value.rootParentIds, `${location}.rootParentIds`);
  assertStringArray(value.headIds, `${location}.headIds`);
  assertStringArray(value.keywords, `${location}.keywords`);
  if (value.recordIds.length !== value.recordCount) {
    throw new Error(`${location}.recordCount does not match recordIds.`);
  }
  if (!isObject(value.roleCounts) ||
      !Number.isInteger(value.roleCounts.user) ||
      !Number.isInteger(value.roleCounts.assistant)) {
    throw new Error(`${location}.roleCounts is invalid.`);
  }
}

async function readArchiveIndex(path: string): Promise<ArchiveIndex> {
  const text = await readTextIfPresent(path);
  if (text === null) return emptyIndex();
  const parsed = parseJson(path, text);
  if (!isObject(parsed) || parsed.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported or invalid archive index at ${path}.`);
  }
  if (parsed.updatedAt !== null && typeof parsed.updatedAt !== "string") {
    throw new Error(`Invalid updatedAt in archive index ${path}.`);
  }
  if (!Array.isArray(parsed.chunks)) {
    throw new Error(`Invalid chunks array in archive index ${path}.`);
  }

  const episodeIds = new Set<string>();
  for (let index = 0; index < parsed.chunks.length; index += 1) {
    const item = parsed.chunks[index];
    assertMetadata(item, `${path}.chunks[${index}]`);
    if (episodeIds.has(item.episodeId)) {
      throw new Error(`Duplicate episode ${item.episodeId} in ${path}.`);
    }
    episodeIds.add(item.episodeId);
  }
  return parsed as unknown as ArchiveIndex;
}

function emptyState(): JournalState {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    createdAt: null,
    updatedAt: null,
    lastIngestedAt: null,
    currentHeadId: null,
    branchHeads: [],
    activeLimit: DEFAULT_ACTIVE_LIMIT,
    episodeSize: DEFAULT_EPISODE_SIZE,
    totalRecords: 0,
    activeRecords: 0,
    archivedRecords: 0,
    archivedChunks: 0,
  };
}

async function readState(path: string): Promise<JournalState> {
  const text = await readTextIfPresent(path);
  if (text === null) return emptyState();
  const parsed = parseJson(path, text);
  if (!isObject(parsed) || parsed.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported or invalid journal state at ${path}.`);
  }
  for (const field of ["createdAt", "updatedAt", "lastIngestedAt", "currentHeadId"] as const) {
    assertNullableString(parsed[field], `${path}.${field}`);
  }
  if (!Array.isArray(parsed.branchHeads) ||
      parsed.branchHeads.some((item) => typeof item !== "string")) {
    throw new Error(`Invalid branchHeads in journal state ${path}.`);
  }
  for (const field of [
    "activeLimit",
    "episodeSize",
    "totalRecords",
    "activeRecords",
    "archivedRecords",
    "archivedChunks",
  ] as const) {
    if (!Number.isInteger(parsed[field]) || Number(parsed[field]) < 0) {
      throw new Error(`Invalid ${field} in journal state ${path}.`);
    }
  }
  return parsed as unknown as JournalState;
}

function assertEpisodeId(value: unknown): asserts value is string {
  if (typeof value !== "string" ||
      !new RegExp(`^${EPISODE_ID_PREFIX}[a-f0-9]{64}$`).test(value)) {
    throw new Error(`Invalid archive episode ID: ${String(value)}`);
  }
}

function createEpisodeId(records: readonly JournalRecord[]): string {
  if (!records.length) throw new Error("Cannot create an empty archive episode.");
  const canonical = JSON.stringify([
    // Existing content-addressed episode IDs remain valid across the rename.
    `memory-keeper-episode-v${JOURNAL_SCHEMA_VERSION}`,
    records.map((record) => record.id),
  ]);
  return EPISODE_ID_PREFIX + createHash("sha256").update(canonical).digest("hex");
}

function assertChunk(value: unknown, location: string): asserts value is ArchiveChunk {
  if (!isObject(value) || value.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported or invalid archive chunk at ${location}.`);
  }
  assertEpisodeId(value.episodeId);
  assertString(value.createdAt, `${location}.createdAt`);
  if (!Array.isArray(value.records) || !value.records.length) {
    throw new Error(`Archive chunk ${location} has no records.`);
  }
  const ids = new Set<string>();
  for (let index = 0; index < value.records.length; index += 1) {
    const record = value.records[index];
    assertRecord(record, `${location}.records[${index}]`);
    if (ids.has(record.id)) {
      throw new Error(`Duplicate record ${record.id} in archive chunk ${location}.`);
    }
    ids.add(record.id);
  }
  if (createEpisodeId(value.records) !== value.episodeId) {
    throw new Error(`Archive chunk content hash mismatch at ${location}.`);
  }
}

async function readChunkFile(path: string): Promise<ArchiveChunk | null> {
  const text = await readTextIfPresent(path);
  if (text === null) return null;
  const parsed = parseJson(path, text);
  assertChunk(parsed, path);
  return parsed;
}

function messageParts(input: JournalMessageInput): {
  role: string;
  text: string;
  timestamp?: string;
} {
  const candidate = input as Partial<JournalMethodMessageInput> & {
    role?: unknown;
    text?: unknown;
    content?: unknown;
    timestamp?: unknown;
  };

  let role: unknown;
  let text: unknown;
  if (typeof candidate.getRole === "function" && typeof candidate.getText === "function") {
    role = candidate.getRole();
    text = candidate.getText();
  } else {
    role = candidate.role;
    text = candidate.text ?? candidate.content;
  }
  if (typeof role !== "string" || typeof text !== "string") {
    throw new Error("Journal messages must expose a string role and text/content.");
  }
  if (candidate.timestamp !== undefined && typeof candidate.timestamp !== "string") {
    throw new Error("Journal message timestamp must be a string when provided.");
  }
  return {
    role: role.toLowerCase(),
    text,
    ...(candidate.timestamp ? { timestamp: candidate.timestamp } : {}),
  };
}

function parseHistory(history: readonly JournalMessageInput[]): ParsedInputMessage[] {
  const parsed: ParsedInputMessage[] = [];
  for (const input of history) {
    const message = messageParts(input);
    if (message.role !== "user" && message.role !== "assistant") continue;
    parsed.push({
      role: message.role,
      text: sanitizeJournalMessageText(message.role, message.text),
      ...(message.timestamp ? { sourceTimestamp: message.timestamp } : {}),
    });
  }
  return parsed;
}

function appendCurrentUser(
  messages: ParsedInputMessage[],
  currentUser: string | JournalMessageInput | null | undefined,
): void {
  if (currentUser === undefined || currentUser === null) return;
  const parsed = typeof currentUser === "string"
    ? { role: "user", text: currentUser }
    : messageParts(currentUser);
  if (parsed.role !== "user") {
    throw new Error("currentUser must have the user role.");
  }
  const cleanText = stripLITMemoryKeeperInjectedContext(parsed.text);
  messages.push({
    role: "user",
    text: cleanText,
    ...(parsed.timestamp ? { sourceTimestamp: parsed.timestamp } : {}),
  });
}

function buildConversationRecords(
  messages: readonly ParsedInputMessage[],
  capturedAt: string,
): JournalRecord[] {
  const records: JournalRecord[] = [];
  let parentId: string | null = null;
  for (let depth = 0; depth < messages.length; depth += 1) {
    const message = messages[depth];
    const text = sanitizeJournalMessageText(message.role, message.text);
    const normalizedText = normalizeJournalText(text);
    const id = createJournalRecordId(parentId, message.role, normalizedText);
    records.push({
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      id,
      parentId,
      role: message.role,
      text,
      normalizedText,
      depth,
      capturedAt,
      ...(message.sourceTimestamp ? { sourceTimestamp: message.sourceTimestamp } : {}),
    });
    parentId = id;
  }
  return records;
}

function keywordList(records: readonly JournalRecord[]): string[] {
  const frequencies = new Map<string, number>();
  for (const record of records) {
    const words = record.normalizedText.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) ?? [];
    for (const rawWord of words) {
      const word = rawWord.replace(/^['’_-]+|['’_-]+$/g, "");
      if (word.length < 3 || KEYWORD_STOP_WORDS.has(word)) continue;
      frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
    }
  }
  return [...frequencies.entries()]
    .sort(([leftWord, leftCount], [rightWord, rightCount]) =>
      rightCount - leftCount || leftWord.localeCompare(rightWord))
    .slice(0, 32)
    .map(([word]) => word);
}

function previewFor(records: readonly JournalRecord[]): string {
  const preview = records
    .map((record) => `${record.role}: ${record.normalizedText.replace(/\s+/g, " ")}`)
    .filter((line) => !line.endsWith(": "))
    .join(" | ");
  return preview.length <= 480 ? preview : `${preview.slice(0, 477)}...`;
}

function metadataFor(chunk: ArchiveChunk): ArchiveChunkMetadata {
  const ids = new Set(chunk.records.map((record) => record.id));
  const referencedParents = new Set(
    chunk.records
      .map((record) => record.parentId)
      .filter((parentId): parentId is string => parentId !== null && ids.has(parentId)),
  );
  const rootParentIds = [...new Set(
    chunk.records
      .map((record) => record.parentId)
      .filter((parentId): parentId is string => parentId !== null && !ids.has(parentId)),
  )].sort();
  const headIds = chunk.records
    .map((record) => record.id)
    .filter((id) => !referencedParents.has(id));
  const depths = chunk.records.map((record) => record.depth);
  const roleCounts: Record<JournalRole, number> = { user: 0, assistant: 0 };
  for (const record of chunk.records) roleCounts[record.role] += 1;

  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    episodeId: chunk.episodeId,
    file: `${chunk.episodeId}.json`,
    createdAt: chunk.createdAt,
    recordCount: chunk.records.length,
    recordIds: chunk.records.map((record) => record.id),
    firstRecordId: chunk.records[0].id,
    lastRecordId: chunk.records[chunk.records.length - 1].id,
    rootParentIds,
    headIds,
    minDepth: Math.min(...depths),
    maxDepth: Math.max(...depths),
    firstCapturedAt: chunk.records[0].capturedAt,
    lastCapturedAt: chunk.records[chunk.records.length - 1].capturedAt,
    roleCounts,
    keywords: keywordList(chunk.records),
    preview: previewFor(chunk.records),
  };
}

function archivedRecordIds(index: ArchiveIndex): Set<string> {
  return new Set(index.chunks.flatMap((chunk) => chunk.recordIds));
}

function assertArchiveIndexNotBehindState(
  state: JournalState,
  index: ArchiveIndex,
  indexPath: string,
): void {
  const indexedRecords = archivedRecordIds(index).size;
  if (state.archivedChunks > index.chunks.length || state.archivedRecords > indexedRecords) {
    throw new Error(
      `Archive index ${indexPath} is behind the journal state; run @sync before capture.`,
    );
  }
}

async function assertNoUnindexedArchiveChunks(
  paths: JournalPaths,
  index: ArchiveIndex,
): Promise<void> {
  const indexed = new Set(index.chunks.map((chunk) => chunk.episodeId));
  let entries;
  try {
    entries = await readdir(paths.chunksDirectory, { withFileTypes: true });
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()
      || !entry.name.startsWith(EPISODE_ID_PREFIX)
      || !entry.name.endsWith(".json")) {
      continue;
    }
    const episodeId = entry.name.slice(0, -".json".length);
    assertEpisodeId(episodeId);
    if (!indexed.has(episodeId)) {
      throw new Error(
        `Unindexed archive chunk ${entry.name} found; run @sync before capture or recall.`,
      );
    }
  }
}

function uniqueRecordCount(
  active: readonly JournalRecord[],
  index: ArchiveIndex,
): { total: number; archived: number } {
  const archived = archivedRecordIds(index);
  const all = new Set(archived);
  for (const record of active) all.add(record.id);
  return { total: all.size, archived: archived.size };
}

function withComputedCounts(
  state: JournalState,
  active: readonly JournalRecord[],
  index: ArchiveIndex,
): JournalState {
  const counts = uniqueRecordCount(active, index);
  return {
    ...state,
    totalRecords: counts.total,
    activeRecords: active.length,
    archivedRecords: counts.archived,
    archivedChunks: index.chunks.length,
  };
}

function validateLimits(activeLimit: number, episodeSize: number): void {
  if (!Number.isInteger(activeLimit) || activeLimit < 1) {
    throw new Error("activeLimit must be a positive integer.");
  }
  if (!Number.isInteger(episodeSize) || episodeSize < 1) {
    throw new Error("episodeSize must be a positive integer.");
  }
  if (episodeSize > activeLimit) {
    throw new Error("episodeSize must not exceed activeLimit.");
  }
}

function normalizeIngestArguments(
  requestOrWorkspace: IngestConversationRequest | string,
  history?: readonly JournalMessageInput[],
  currentUser?: string | JournalMessageInput | null,
  options: JournalIngestOptions = {},
): IngestConversationRequest {
  if (typeof requestOrWorkspace === "string") {
    if (!Array.isArray(history)) {
      throw new Error("ingestConversation requires a visible history array.");
    }
    return {
      workspace: requestOrWorkspace,
      history,
      currentUser,
      ...options,
    };
  }
  return requestOrWorkspace;
}

export function ingestConversation(
  request: IngestConversationRequest,
): Promise<IngestConversationResult>;
export function ingestConversation(
  workspace: string,
  history: readonly JournalMessageInput[],
  currentUser?: string | JournalMessageInput | null,
  options?: JournalIngestOptions,
): Promise<IngestConversationResult>;
export function ingestConversation(
  requestOrWorkspace: IngestConversationRequest | string,
  history?: readonly JournalMessageInput[],
  currentUser?: string | JournalMessageInput | null,
  options: JournalIngestOptions = {},
): Promise<IngestConversationResult> {
  const request = normalizeIngestArguments(
    requestOrWorkspace,
    history,
    currentUser,
    options,
  );
  const paths = getJournalPaths(request.workspace);

  return enqueueWorkspaceOperation(paths, async () => {
    const now = new Date().toISOString();
    const existingState = await readState(paths.state);
    const activeLimit = request.activeLimit ?? existingState.activeLimit;
    const episodeSize = request.episodeSize ?? existingState.episodeSize;
    validateLimits(activeLimit, episodeSize);

    const messages = parseHistory(request.history);
    appendCurrentUser(messages, request.currentUser);
    const visibleRecords = buildConversationRecords(messages, now);
    const visibleIds = new Set(visibleRecords.map((record) => record.id));
    const headId = visibleRecords.at(-1)?.id ?? null;

    await ensureJournalDirectories(paths);
    const [storedActive, archiveIndex] = await Promise.all([
      readActiveRecords(paths.active),
      readArchiveIndex(paths.index),
    ]);
    assertArchiveIndexNotBehindState(existingState, archiveIndex, paths.index);
    await assertNoUnindexedArchiveChunks(paths, archiveIndex);
    const archivedIds = archivedRecordIds(archiveIndex);
    const active = storedActive.filter((record) => !archivedIds.has(record.id));
    const activeById = new Map(active.map((record) => [record.id, record]));
    const knownIds = new Set([...archivedIds, ...activeById.keys()]);
    const addedRecordIds: string[] = [];

    for (const record of visibleRecords) {
      const existing = activeById.get(record.id);
      if (existing) {
        if (existing.parentId !== record.parentId ||
            existing.role !== record.role ||
            existing.normalizedText !== record.normalizedText) {
          throw new Error(`Content-addressed journal collision for ${record.id}.`);
        }
        continue;
      }
      if (knownIds.has(record.id)) continue;
      active.push(record);
      activeById.set(record.id, record);
      knownIds.add(record.id);
      addedRecordIds.push(record.id);
    }

    const archivedEpisodeIds: string[] = [];
    while (active.length > activeLimit) {
      const episodeRecords = active.slice(0, episodeSize);
      const episodeId = createEpisodeId(episodeRecords);
      const chunk: ArchiveChunk = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        episodeId,
        createdAt: now,
        records: episodeRecords,
      };
      await writeJsonAtomic(paths.chunk(episodeId), chunk);

      const metadata = metadataFor(chunk);
      const existingMetadata = archiveIndex.chunks.find(
        (item) => item.episodeId === episodeId,
      );
      if (existingMetadata &&
          JSON.stringify(existingMetadata.recordIds) !== JSON.stringify(metadata.recordIds)) {
        throw new Error(`Archive episode collision for ${episodeId}.`);
      }
      if (!existingMetadata) archiveIndex.chunks.push(metadata);
      active.splice(0, episodeRecords.length);
      archivedEpisodeIds.push(episodeId);
    }

    archiveIndex.updatedAt = now;
    const branchHeads = existingState.branchHeads.filter(
      (knownHead) => !visibleIds.has(knownHead),
    );
    if (headId && !branchHeads.includes(headId)) branchHeads.push(headId);
    const boundedBranchHeads = branchHeads.slice(-MAX_BRANCH_HEADS);

    let state: JournalState = {
      ...existingState,
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      createdAt: existingState.createdAt ?? now,
      updatedAt: now,
      lastIngestedAt: now,
      currentHeadId: headId,
      branchHeads: boundedBranchHeads,
      activeLimit,
      episodeSize,
    };
    state = withComputedCounts(state, active, archiveIndex);

    // Chunks are written first. Indexing them before pruning active.jsonl means
    // a crash can at worst leave duplicate recoverable records, never lost raw
    // messages. Every read filters that recoverable overlap by record ID.
    await writeJsonAtomic(paths.index, archiveIndex);
    await writeActiveRecords(paths.active, active);
    await writeJsonAtomic(paths.state, state);

    return {
      snapshot: { paths, state, activeRecords: active, archiveIndex },
      headId,
      addedRecordIds,
      archivedEpisodeIds,
    };
  });
}

/** Load the active journal and searchable archive metadata without mutating it. */
export function loadJournalSnapshot(workspace: string): Promise<JournalSnapshot> {
  const paths = getJournalPaths(workspace);
  return enqueueWorkspaceOperation(paths, async () => {
    const [storedState, storedActive, archiveIndex] = await Promise.all([
      readState(paths.state),
      readActiveRecords(paths.active),
      readArchiveIndex(paths.index),
    ]);
    assertArchiveIndexNotBehindState(storedState, archiveIndex, paths.index);
    await assertNoUnindexedArchiveChunks(paths, archiveIndex);
    const archivedIds = archivedRecordIds(archiveIndex);
    const activeRecords = storedActive.filter((record) => !archivedIds.has(record.id));
    const state = withComputedCounts(storedState, activeRecords, archiveIndex);
    return { paths, state, activeRecords, archiveIndex };
  });
}

/** Load one raw archived episode. Missing episodes return null; corruption throws. */
export function loadArchiveChunk(
  workspace: string,
  episodeId: string,
): Promise<ArchiveChunk | null> {
  const paths = getJournalPaths(workspace);
  assertEpisodeId(episodeId);
  return enqueueWorkspaceOperation(
    paths,
    () => readChunkFile(paths.chunk(episodeId)),
  );
}

/**
 * Rebuild searchable chunk metadata from content-addressed chunk files. This
 * also repairs crash-only overlap by removing already archived IDs from the
 * active journal; it never deletes raw chunk files.
 */
export function rebuildIndex(workspace: string): Promise<JournalSnapshot> {
  const paths = getJournalPaths(workspace);
  return enqueueWorkspaceOperation(paths, async () => {
    await ensureJournalDirectories(paths);
    const entries = await readdir(paths.chunksDirectory, { withFileTypes: true });
    const chunks: ArchiveChunk[] = [];
    for (const entry of entries) {
      if (!entry.isFile() ||
          !entry.name.startsWith(EPISODE_ID_PREFIX) ||
          !entry.name.endsWith(".json")) {
        continue;
      }
      const episodeId = entry.name.slice(0, -".json".length);
      assertEpisodeId(episodeId);
      const chunk = await readChunkFile(join(paths.chunksDirectory, entry.name));
      if (!chunk) continue;
      if (chunk.episodeId !== episodeId) {
        throw new Error(`Archive filename/content mismatch for ${entry.name}.`);
      }
      chunks.push(chunk);
    }

    chunks.sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt) ||
      left.episodeId.localeCompare(right.episodeId));
    const now = new Date().toISOString();
    const archiveIndex: ArchiveIndex = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      updatedAt: now,
      chunks: chunks.map(metadataFor),
    };

    const seenArchived = new Set<string>();
    for (const metadata of archiveIndex.chunks) {
      for (const recordId of metadata.recordIds) {
        if (seenArchived.has(recordId)) {
          throw new Error(`Archived journal record ${recordId} occurs in multiple episodes.`);
        }
        seenArchived.add(recordId);
      }
    }

    const [storedState, storedActive] = await Promise.all([
      readState(paths.state),
      readActiveRecords(paths.active),
    ]);
    const activeRecords = storedActive.filter(
      (record) => !seenArchived.has(record.id),
    );
    let state: JournalState = {
      ...storedState,
      createdAt: storedState.createdAt ?? now,
      updatedAt: now,
    };
    state = withComputedCounts(state, activeRecords, archiveIndex);

    await writeJsonAtomic(paths.index, archiveIndex);
    await writeActiveRecords(paths.active, activeRecords);
    await writeJsonAtomic(paths.state, state);
    return { paths, state, activeRecords, archiveIndex };
  });
}
