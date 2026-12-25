// Copyright (c) 2026 Lunder IT (LIT). All rights reserved.
// Part of LIT Memory Keeper. See LICENSE for permissions.

import {
  loadArchiveChunk,
  sanitizeJournalMessageText,
  stripAssistantReasoning,
  stripLITMemoryKeeperInjectedContext,
  type JournalRecord,
  type JournalSnapshot,
} from "./journal.js";
import type { HandoffTurn, VoiceAnchor } from "./retrieval.js";

const DEFAULT_MAX_HANDOFF_TURN_CHARS = 1_600;
const MIN_VOICE_QUOTE_CHARS = 18;
const MAX_VOICE_QUOTE_CHARS = 220;
const MAX_VOICE_ANCHORS_DEFAULT = 4;

export interface SelectHandoffOptions {
  /** Maximum number of recent chronological turns to return. */
  maxTurns: number;
  /** Record IDs already visible in the active chat window (excluded). */
  excludeIds?: ReadonlySet<string>;
  /** Maximum characters per individual handoff turn. */
  maxTurnChars?: number;
}

export interface ExtractVoiceAnchorOptions {
  /** Maximum number of verbatim dialogue anchors to return. */
  maxAnchors?: number;
  /** Known character names (from characters/*.json or session participants). */
  characterNames?: readonly string[];
  /** Record IDs already covered by the handoff tail or active window. */
  excludeRecordIds?: ReadonlySet<string>;
}

/**
 * Clean a raw turn for verbatim handoff while preserving paragraph breaks and
 * quotation formatting (unlike compactText, which collapses newlines).
 */
export function cleanVerbatimTurnText(input: string, maxChars = DEFAULT_MAX_HANDOFF_TURN_CHARS): string {
  const cleaned = stripLITMemoryKeeperInjectedContext(String(input ?? ""))
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[\t ]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  // Keep the ending of an overly long turn so immediate scene momentum stays intact.
  const sliceStart = Math.max(0, cleaned.length - (maxChars - 1));
  const tail = cleaned.slice(sliceStart).trimStart();
  return `…${tail}`;
}

function recordTimestampMs(record: JournalRecord): number {
  const raw = record.sourceTimestamp ?? record.capturedAt;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Resolve the most recent branch-coherent sequence of raw turns from the hot
 * journal (and newest archive chunk if the hot journal has fewer turns than
 * requested), returning them in strict chronological order (oldest -> newest).
 */
export async function selectHandoffTurns(
  workspace: string,
  snapshot: JournalSnapshot | null,
  options: SelectHandoffOptions,
): Promise<{ turns: HandoffTurn[]; scannedRecords: JournalRecord[] }> {
  const maxTurns = Math.max(0, Math.floor(options.maxTurns));
  if (!snapshot) return { turns: [], scannedRecords: [] };

  const exclude = options.excludeIds ?? new Set<string>();
  const maxTurnChars = Math.max(120, Math.floor(options.maxTurnChars ?? DEFAULT_MAX_HANDOFF_TURN_CHARS));

  // Build lookup map from active records first.
  const byId = new Map<string, JournalRecord>();
  for (const record of snapshot.activeRecords) {
    byId.set(record.id, record);
  }

  // If the hot journal alone may not have enough non-excluded records to fill
  // both handoff + voice anchors, lazily load the newest archive chunk.
  const nonExcludedActive = snapshot.activeRecords.filter((r) => !exclude.has(r.id));
  if (nonExcludedActive.length < Math.max(maxTurns + 6, 10) && snapshot.archiveIndex.chunks.length > 0) {
    const newestChunkMeta = [...snapshot.archiveIndex.chunks]
      .sort((a, b) => Date.parse(b.lastCapturedAt || b.createdAt) - Date.parse(a.lastCapturedAt || a.createdAt))[0];
    if (newestChunkMeta) {
      try {
        const loaded = await loadArchiveChunk(workspace, newestChunkMeta.episodeId);
        if (loaded) {
          for (const record of loaded.records) {
            if (!byId.has(record.id)) byId.set(record.id, record);
          }
        }
      } catch {
        // Fail open: keep active records only if archive chunk is unreadable.
      }
    }
  }

  const allRecords = [...byId.values()];
  if (!allRecords.length) return { turns: [], scannedRecords: [] };

  // Find the most recent non-excluded head to walk backwards from.
  const headCandidates: JournalRecord[] = [];
  if (snapshot.state.currentHeadId && byId.has(snapshot.state.currentHeadId)) {
    headCandidates.push(byId.get(snapshot.state.currentHeadId)!);
  }
  for (const branchHeadId of [...snapshot.state.branchHeads].reverse()) {
    const rec = byId.get(branchHeadId);
    if (rec && !headCandidates.some((c) => c.id === rec.id)) {
      headCandidates.push(rec);
    }
  }

  // Pick the best starting record not in `exclude`. If the current head IS in
  // `exclude` (e.g., the brand-new turn 1 user message), walk up its parent chain
  // first; otherwise pick the newest non-excluded branch head.
  let cursor: JournalRecord | undefined;
  for (const candidate of headCandidates) {
    let probe: JournalRecord | undefined = candidate;
    const seenProbe = new Set<string>();
    while (probe && !seenProbe.has(probe.id)) {
      seenProbe.add(probe.id);
      if (!exclude.has(probe.id)) {
        cursor = probe;
        break;
      }
      probe = probe.parentId ? byId.get(probe.parentId) : undefined;
    }
    if (cursor) break;
  }

  if (!cursor) {
    // Fallback: newest non-excluded record by timestamp/depth.
    cursor = allRecords
      .filter((r) => !exclude.has(r.id))
      .sort((a, b) => recordTimestampMs(b) - recordTimestampMs(a) || b.depth - a.depth)[0];
  }

  if (!cursor) {
    return { turns: [], scannedRecords: allRecords };
  }

  // Walk parent links backwards to gather branch-coherent chronological turns.
  const walked: JournalRecord[] = [];
  const visited = new Set<string>();
  let node: JournalRecord | undefined = cursor;
  while (node && !visited.has(node.id) && walked.length < Math.max(maxTurns * 2, 24)) {
    visited.add(node.id);
    if (!exclude.has(node.id)) {
      walked.push(node);
    }
    node = node.parentId ? byId.get(node.parentId) : undefined;
  }

  if (maxTurns === 0) {
    return { turns: [], scannedRecords: walked.length ? walked : allRecords };
  }

  const chosen = walked
    .slice(0, maxTurns)
    .reverse()
    .flatMap((record): HandoffTurn[] => {
      const text = cleanVerbatimTurnText(
        sanitizeJournalMessageText(record.role, record.text),
        maxTurnChars,
      );
      if (!text) return [];
      return [{
        id: record.id,
        role: record.role,
        text,
        ...(record.sourceTimestamp || record.capturedAt
          ? { timestamp: record.sourceTimestamp ?? record.capturedAt }
          : {}),
      }];
    });

  return {
    turns: chosen,
    scannedRecords: walked.length ? walked : allRecords,
  };
}

interface QuoteCandidate {
  quote: string;
  speaker?: string;
  score: number;
  sourceRecordId: string;
  timestamp?: string;
}

const QUOTE_PATTERN = /(?:"([^"\r\n]{18,220})"|“([^”\r\n]{18,220})”)/gu;

function normalizeQuoteKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectNearbySpeaker(
  fullText: string,
  matchStart: number,
  matchEnd: number,
  characterNames: readonly string[],
): string | undefined {
  if (!characterNames.length) return undefined;
  const windowStart = Math.max(0, matchStart - 120);
  const windowEnd = Math.min(fullText.length, matchEnd + 120);
  const surrounding = fullText.slice(windowStart, windowEnd);

  let bestName: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  const quoteCenter = (matchStart - windowStart) + ((matchEnd - matchStart) / 2);

  for (const rawName of characterNames) {
    const name = rawName.trim();
    if (name.length < 2) continue;
    const firstToken = name.split(/\s+/)[0] ?? name;
    const pattern = new RegExp(`\\b${escapeRegExp(firstToken)}\\b`, "giu");
    for (const match of surrounding.matchAll(pattern)) {
      if (match.index === undefined) continue;
      const distance = Math.abs(match.index - quoteCenter);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestName = name;
      }
    }
  }
  return bestName;
}

function scoreVoiceQuote(quote: string, hasSpeaker: boolean, recencyRank: number): number {
  let score = 0.4;
  // Sweet spot for punchy dialogue voice lines: 35..160 chars.
  if (quote.length >= 35 && quote.length <= 160) score += 0.25;
  else if (quote.length >= 24 && quote.length <= 200) score += 0.12;
  // Expressive punctuation / conversational contractions indicate authentic voice.
  if (/[?!—]|\.{3}|'/.test(quote)) score += 0.15;
  if (hasSpeaker) score += 0.2;
  // Slight recency preference without drowning out older distinctive lines.
  score += Math.max(0, 0.15 - recencyRank * 0.015);
  return score;
}

/**
 * Deterministically extract short verbatim dialogue lines from prior assistant
 * turns so a fresh chat locks onto established character voices immediately.
 */
export function extractVoiceAnchors(
  records: readonly JournalRecord[],
  options: ExtractVoiceAnchorOptions = {},
): VoiceAnchor[] {
  const maxAnchors = Math.max(0, Math.floor(options.maxAnchors ?? MAX_VOICE_ANCHORS_DEFAULT));
  if (maxAnchors === 0 || !records.length) return [];

  const exclude = options.excludeRecordIds ?? new Set<string>();
  const characterNames = (options.characterNames ?? []).filter((n) => n.trim().length >= 2);

  // Newest assistant records first.
  const assistantRecords = records
    .filter((r) => r.role === "assistant" && !exclude.has(r.id))
    .sort((a, b) => recordTimestampMs(b) - recordTimestampMs(a) || b.depth - a.depth)
    .slice(0, 32);

  const candidates: QuoteCandidate[] = [];
  assistantRecords.forEach((record, recencyRank) => {
    const cleaned = stripAssistantReasoning(stripLITMemoryKeeperInjectedContext(record.text));
    for (const match of cleaned.matchAll(QUOTE_PATTERN)) {
      const rawQuote = (match[1] ?? match[2] ?? "").replace(/\s+/g, " ").trim();
      if (rawQuote.length < MIN_VOICE_QUOTE_CHARS || rawQuote.length > MAX_VOICE_QUOTE_CHARS) {
        continue;
      }
      // Skip JSON-like or code-like strings accidentally matched in quotes.
      if (/[{}[\]]|https?:\/\//i.test(rawQuote)) continue;
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const speaker = detectNearbySpeaker(cleaned, start, end, characterNames);
      candidates.push({
        quote: rawQuote,
        ...(speaker ? { speaker } : {}),
        score: scoreVoiceQuote(rawQuote, Boolean(speaker), recencyRank),
        sourceRecordId: record.id,
        timestamp: record.sourceTimestamp ?? record.capturedAt,
      });
    }
  });

  candidates.sort((a, b) => b.score - a.score);

  const selected: VoiceAnchor[] = [];
  const seenQuotes = new Set<string>();
  const speakerCounts = new Map<string, number>();
  const recordCounts = new Map<string, number>();

  for (const candidate of candidates) {
    if (selected.length >= maxAnchors) break;
    const key = normalizeQuoteKey(candidate.quote);
    if (key.length < 12 || seenQuotes.has(key)) continue;
    // Avoid taking multiple anchors from the exact same turn when others exist.
    if ((recordCounts.get(candidate.sourceRecordId) ?? 0) >= 1 && candidates.length > maxAnchors) {
      continue;
    }
    const speakerKey = candidate.speaker?.toLowerCase();
    if (speakerKey && (speakerCounts.get(speakerKey) ?? 0) >= 2) {
      continue;
    }
    seenQuotes.add(key);
    recordCounts.set(candidate.sourceRecordId, (recordCounts.get(candidate.sourceRecordId) ?? 0) + 1);
    if (speakerKey) speakerCounts.set(speakerKey, (speakerCounts.get(speakerKey) ?? 0) + 1);

    selected.push({
      id: `voice:${candidate.sourceRecordId}:${selected.length + 1}`,
      ...(candidate.speaker ? { speaker: candidate.speaker } : {}),
      quote: candidate.quote,
      sourceRecordId: candidate.sourceRecordId,
      ...(candidate.timestamp ? { timestamp: candidate.timestamp } : {}),
    });
  }

  return selected;
}
