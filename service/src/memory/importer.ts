import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type {
  ImportCommitResponse,
  ImportDryRunResponse,
  ImportFormat,
  ImportInvalidRow,
  ImportOptions,
  ImportPreviewItem,
  ImportRequest,
  MemoryOrigin,
  MemoryStatus,
  MemoryTrack,
} from "../../../shared/memory";
import {
  importedCardAction,
  matchesNativeExport,
  type MemoryStore,
  type UpsertImportedCardInput,
} from "./store";

const FACT_CATEGORIES = new Set([
  "user_profile",
  "environment_infra",
  "up",
  "env",
  "fact",
  "facts",
  "profile",
  "infra",
  "environment",
]);

const BEHAVIOR_CATEGORIES = new Set([
  "preference_taste",
  "lesson_antipattern",
  "behavior",
  "behavioral",
  "craft",
  "rule",
  "taste",
  "lesson",
  "core_rule",
]);

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function optStr(v: unknown): string | null {
  const s = str(v);
  return s || null;
}

function messageTimestamp(value: unknown): string | null {
  if (typeof value !== "number") return optStr(value);
  const date = new Date(Math.abs(value) < 1e11 ? value * 1000 : value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function inferTrack(
  rawTrack: string,
  category: string,
  id: string,
  defaultTrack: MemoryTrack,
): MemoryTrack {
  const t = rawTrack.toLowerCase();
  if (t === "fact" || t === "facts") return "fact";
  if (t === "behavior" || t === "behavioral") return "behavior";

  const c = category.toLowerCase();
  if (FACT_CATEGORIES.has(c)) return "fact";
  if (BEHAVIOR_CATEGORIES.has(c)) return "behavior";

  if (/^L2-(?:UP|ENV)-/i.test(id)) return "fact";
  return defaultTrack;
}

function inferCategory(rawCategory: string, id: string, track: MemoryTrack): string {
  if (rawCategory) return rawCategory;
  if (/^L2-UP-/i.test(id)) return "user_profile";
  if (/^L2-ENV-/i.test(id)) return "environment_infra";
  return track === "fact" ? "user_profile" : "preference_taste";
}

function extractLineageEdges(
  raw: Record<string, unknown>,
): Array<{ sourceId: string; relation: string }> {
  const rawEdges = raw.lineage_edges ?? raw.lineageEdges;
  if (!Array.isArray(rawEdges)) return [];
  const out: Array<{ sourceId: string; relation: string }> = [];
  for (const item of rawEdges) {
    if (!isObj(item)) continue;
    const sourceId = str(item.source_id) || str(item.sourceId);
    if (!sourceId) continue;
    const relation = str(item.relation) || "derived_from";
    out.push({ sourceId, relation });
  }
  return out;
}

function parseImportStatus(raw: unknown): MemoryStatus | undefined {
  if (raw === "active" || raw === "archived" || raw === "superseded") return raw;
  return undefined;
}

function extractSourceIds(raw: Record<string, unknown>): string[] {
  const candidate = raw.source_ids ?? raw.sourceIds ?? raw.sources ?? raw.lineage;
  if (Array.isArray(candidate)) {
    return candidate
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function parsePlanTextCard(text: string): {
  title: string;
  content: string;
  scopeCondition: string;
  asOfRange: string | null;
} {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length <= 1) {
    return { title: "", content: text.trim(), scopeCondition: "", asOfRange: null };
  }
  let asOfRange: string | null = null;
  if (/^\d{4}-\d{2}-\d{2}(?:\s*~\s*\d{4}-\d{2}-\d{2})?$/.test(lines[lines.length - 1])) {
    asOfRange = lines.pop()!;
  }
  let scopeCondition = "";
  if (lines.length >= 2 && /^(?:适用|适用边界[:：]|Scope[:：])/i.test(lines[lines.length - 1])) {
    scopeCondition = lines.pop()!.replace(/^(?:适用边界[:：]|Scope[:：])\s*/i, "");
  }
  const title = lines.length >= 2 && lines[0].length <= 80 ? lines.shift()! : "";
  return { title, content: lines.join("\n"), scopeCondition, asOfRange };
}

function detectFormat(
  rawText: string,
  hint: ImportFormat | undefined,
): Exclude<ImportFormat, "auto"> {
  if (hint && hint !== "auto") return hint;
  const trimmed = rawText.trimStart();
  if (!trimmed) return "jsonl";
  if (trimmed.startsWith("[")) return "json";
  if (trimmed.startsWith("{")) {
    // Distinguish pretty-printed / single JSON document vs newline-delimited JSONL.
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      return "jsonl";
    }
  }
  return "markdown";
}

interface ExtractedRawRow {
  row: number;
  raw: Record<string, unknown>;
  envelopeCategory?: string;
}

function parseJsonlRows(text: string): { rows: ExtractedRawRow[]; invalid: ImportInvalidRow[] } {
  const rows: ExtractedRawRow[] = [];
  const invalid: ImportInvalidRow[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isObj(parsed)) {
        invalid.push({ row: i + 1, reason: "Expected a JSON object", snippet: line.slice(0, 80) });
      } else {
        rows.push({ row: i + 1, raw: parsed });
      }
    } catch {
      invalid.push({
        row: i + 1,
        reason: "Invalid JSON",
      });
    }
  }
  return { rows, invalid };
}

function parseJsonRows(text: string): { rows: ExtractedRawRow[]; invalid: ImportInvalidRow[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      rows: [],
      invalid: [
        {
          row: 1,
          reason: "Invalid JSON document",
        },
      ],
    };
  }

  const rows: ExtractedRawRow[] = [];
  const invalid: ImportInvalidRow[] = [];

  const pushList = (list: unknown[], envelopeCategory?: string) => {
    list.forEach((item, idx) => {
      if (!isObj(item)) {
        invalid.push({ row: idx + 1, reason: "Expected object item in array" });
      } else {
        rows.push({ row: idx + 1, raw: item, envelopeCategory });
      }
    });
  };

  if (Array.isArray(parsed)) {
    pushList(parsed);
    return { rows, invalid };
  }

  if (isObj(parsed)) {
    const topCategory = str(parsed.category);
    if (isObj(parsed.data) && Array.isArray(parsed.data.active_memories)) {
      const cat = str(parsed.data.category) || topCategory || undefined;
      pushList(parsed.data.active_memories, cat);
      return { rows, invalid };
    }
    if (Array.isArray(parsed.active_memories)) {
      pushList(parsed.active_memories, topCategory || undefined);
      return { rows, invalid };
    }
    if (Array.isArray(parsed.memories)) {
      pushList(parsed.memories, topCategory || undefined);
      return { rows, invalid };
    }
    if (Array.isArray(parsed.cards)) {
      pushList(parsed.cards, topCategory || undefined);
      return { rows, invalid };
    }
    if (Array.isArray(parsed.core) || Array.isArray(parsed.dyn)) {
      let rowNum = 1;
      for (const item of Array.isArray(parsed.core) ? parsed.core : []) {
        if (isObj(item)) rows.push({ row: rowNum++, raw: { ...item, always_on_core: true } });
      }
      for (const item of Array.isArray(parsed.dyn) ? parsed.dyn : []) {
        if (isObj(item)) rows.push({ row: rowNum++, raw: item });
      }
      return { rows, invalid };
    }
    // Single memory card object
    rows.push({ row: 1, raw: parsed });
    return { rows, invalid };
  }

  return { rows: [], invalid: [{ row: 1, reason: "Unsupported JSON root value" }] };
}

function parseMarkdownRows(text: string): { rows: ExtractedRawRow[]; invalid: ImportInvalidRow[] } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return { rows: [], invalid: [] };

  // Split by horizontal rules (---) or H2 headings (## ...)
  const blocks = normalized
    .split(/\n(?:---+|\*{3,})\n|(?=^##\s+)/m)
    .map((b) => b.trim())
    .filter(Boolean);

  const rows: ExtractedRawRow[] = [];
  const invalid: ImportInvalidRow[] = [];

  blocks.forEach((block, idx) => {
    const lines = block.split("\n");
    let title = "";
    let id = "";
    let track = "";
    let category = "";
    let scopeCondition = "";
    let asOfRange = "";
    let alwaysOnCore = false;
    let sourceIds: string[] = [];
    const bodyLines: string[] = [];

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!title && /^#{1,3}\s+(.+)/.test(line)) {
        title = line.replace(/^#{1,3}\s+/, "").trim();
        continue;
      }
      const kv = /^([A-Za-z_][A-Za-z0-9_\s-]{0,24}):\s*(.+)$/.exec(line.trim());
      if (kv && bodyLines.length === 0) {
        const key = kv[1]
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, "_");
        const val = kv[2].trim();
        if (key === "id" || key === "l2_id") {
          id = val;
          continue;
        }
        if (key === "track") {
          track = val;
          continue;
        }
        if (key === "category") {
          category = val;
          continue;
        }
        if (key === "scope" || key === "scope_condition" || key === "boundary") {
          scopeCondition = val;
          continue;
        }
        if (key === "as_of" || key === "as_of_range" || key === "date") {
          asOfRange = val;
          continue;
        }
        if (key === "core" || key === "always_on_core") {
          alwaysOnCore = /^(?:true|1|yes)$/i.test(val);
          continue;
        }
        if (key === "sources" || key === "source_ids") {
          sourceIds = val
            .split(/[,;\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          continue;
        }
      }
      bodyLines.push(line);
    }

    const content = bodyLines.join("\n").trim();
    if (!content) {
      invalid.push({
        row: idx + 1,
        reason: "Markdown section has no body content",
        snippet: block.slice(0, 80),
      });
      return;
    }

    rows.push({
      row: idx + 1,
      raw: {
        ...(id ? { id } : {}),
        ...(title ? { title } : {}),
        ...(track ? { track } : {}),
        ...(category ? { category } : {}),
        ...(scopeCondition ? { scope_condition: scopeCondition } : {}),
        ...(asOfRange ? { as_of_range: asOfRange } : {}),
        ...(alwaysOnCore ? { always_on_core: true } : {}),
        ...(sourceIds.length ? { source_ids: sourceIds } : {}),
        content,
      },
    });
  });

  return { rows, invalid };
}

function resolvePayloadText(req: ImportRequest): string {
  if (typeof req.content === "string") return req.content;
  if (typeof req.filePath === "string" && req.filePath.trim()) {
    return fs.readFileSync(req.filePath.trim(), "utf8");
  }
  throw new RangeError("Either content or filePath must be provided");
}

interface ParsedImportPlan {
  detectedFormat: Exclude<ImportFormat, "auto">;
  totalRows: number;
  filteredOutRows: number;
  invalidRows: ImportInvalidRow[];
  records: UpsertImportedCardInput[];
  existingKeys: ReturnType<MemoryStore["existingCardsForImport"]>["byKey"];
  overwriteProtected: boolean;
  reconcileProjectGuesses: boolean;
  intraBatchDuplicateCount: number;
  missingSourceSentAtCount: number;
}

function parseImportPlan(store: MemoryStore, req: ImportRequest): ParsedImportPlan {
  const options: ImportOptions = req.options ?? {};
  const rawText = resolvePayloadText(req);
  const detectedFormat = detectFormat(rawText, options.format);
  const parsed =
    detectedFormat === "jsonl"
      ? parseJsonlRows(rawText)
      : detectedFormat === "json"
        ? parseJsonRows(rawText)
        : parseMarkdownRows(rawText);

  const includeCats = options.includeCategories?.length
    ? new Set(options.includeCategories.map((c) => c.trim().toLowerCase()).filter(Boolean))
    : null;
  const excludeCats = options.excludeCategories?.length
    ? new Set(options.excludeCategories.map((c) => c.trim().toLowerCase()).filter(Boolean))
    : null;
  const defaultTrack: MemoryTrack = options.defaultTrack ?? "behavior";

  const invalidRows: ImportInvalidRow[] = [...parsed.invalid];
  const candidates: Array<UpsertImportedCardInput & { row: number }> = [];
  let filteredOutRows = 0;
  let intraBatchDuplicateCount = 0;
  let missingSourceSentAtCount = 0;

  for (const item of parsed.rows) {
    const r = item.raw;
    const rawId = str(r.id) || str(r.l2_id);
    const rawCategory = str(r.category) || (item.envelopeCategory ?? "");
    const nativeExport =
      !!rawId &&
      r.import_record_key === null &&
      (r.origin === "manual" || r.origin === "extracted" || r.origin === "synthesized");
    const track = inferTrack(str(r.track), rawCategory, rawId, defaultTrack);
    const category = nativeExport ? rawCategory : inferCategory(rawCategory, rawId, track);
    const lowerCat = category.toLowerCase();

    if (includeCats && (!lowerCat || !includeCats.has(lowerCat))) {
      filteredOutRows++;
      continue;
    }
    if (excludeCats && lowerCat && excludeCats.has(lowerCat)) {
      filteredOutRows++;
      continue;
    }

    let title = str(r.title);
    let content = str(r.content);
    let scopeCondition = str(r.scope_condition) || str(r.scopeCondition) || str(r.boundary);
    let asOfRange = optStr(r.as_of_range) ?? optStr(r.asOfRange);

    // Support plans.json style { id, text } cards cleanly.
    if (!content && typeof r.text === "string" && r.text.trim()) {
      const split = parsePlanTextCard(r.text);
      if (!title) title = split.title;
      content = split.content;
      if (!scopeCondition) scopeCondition = split.scopeCondition;
      if (!asOfRange) asOfRange = split.asOfRange;
    }

    if (!content) {
      invalidRows.push({
        row: item.row,
        reason: "Missing content field",
        snippet: rawId || title || undefined,
      });
      continue;
    }

    const durability = nativeExport
      ? str(r.durability)
      : str(r.durability) || str(r.volatility) || (track === "fact" ? "stable" : "permanent");
    const asOf = optStr(r.as_of) ?? optStr(r.asOf);
    const sourceSentAt = messageTimestamp(r.source_sent_at) ?? messageTimestamp(r.sourceSentAt);
    const sourceTz = optStr(r.source_tz) ?? optStr(r.sourceTz);
    const confidence = optStr(r.confidence);
    // An archive’s guessed label cannot identify a YAAT project. Only explicit scope binds recall.
    const projectScope = optStr(r.project_scope) ?? optStr(r.projectScope);
    const alwaysOnCore =
      options.alwaysOnCore === true ||
      r.always_on_core === true ||
      r.alwaysOnCore === true ||
      r.always_on_core === 1;
    const status = parseImportStatus(r.status);
    const supersededBy = optStr(r.superseded_by) ?? optStr(r.supersededBy);
    const isProtected = r.protected === true || r.protected === 1 ? true : undefined;
    const rawVersion = typeof r.version === "number" ? r.version : undefined;
    const version =
      rawVersion !== undefined && Number.isInteger(rawVersion) && rawVersion >= 1
        ? rawVersion
        : undefined;
    const lineageEdges = extractLineageEdges(r);
    const sourceIds = [
      ...new Set([...extractSourceIds(r), ...lineageEdges.map((edge) => edge.sourceId)]),
    ];

    const rawOrigin = str(r.origin);
    const origin: MemoryOrigin =
      alwaysOnCore && !nativeExport
        ? "core"
        : rawOrigin === "synthesized"
          ? "synthesized"
          : rawOrigin === "manual"
            ? "manual"
            : rawOrigin === "extracted"
              ? "extracted"
              : "imported";

    // Separate import_record_key from memory_lineage so shared L1 sources never collapse cards.
    const explicitKey = str(r.import_record_key) || str(r.importRecordKey);
    const scope =
      scopeCondition || projectScope ? `\0${scopeCondition}\0${projectScope ?? ""}` : "";
    const digest = createHash("sha256")
      .update(
        explicitKey ? `key\0${explicitKey}` : `${track}\0${category}\0${title}\0${content}${scope}`,
      )
      .digest("hex")
      .slice(0, 16);
    const id = rawId || `imp-${digest}`;
    const importRecordKey = explicitKey || (rawId ? `id:${rawId}` : `hash:${digest}`);

    candidates.push({
      row: item.row,
      id,
      explicitId: !!rawId,
      nativeExport: nativeExport && !explicitKey,
      importRecordKey,
      track,
      category,
      title,
      content,
      scopeCondition,
      durability,
      ...(status ? { status } : {}),
      ...(supersededBy !== null ? { supersededBy } : {}),
      alwaysOnCore,
      ...(isProtected ? { protected: true } : {}),
      ...(version ? { version } : {}),
      origin,
      asOf,
      asOfRange,
      sourceSentAt,
      sourceTz,
      confidence,
      projectScope,
      projectGuess: optStr(r.project_guess),
      sourceIds,
      ...(lineageEdges.length > 0 ? { lineageEdges } : {}),
    });
  }

  const { byKey: existingKeys, byId: existingIds } = store.existingCardsForImport(
    candidates.map((r) => r.importRecordKey),
    candidates.map((r) => r.id),
  );
  const recordsByKey = new Map<string, UpsertImportedCardInput>();
  const keysById = new Map<string, string>();
  for (const rec of candidates) {
    const { id, importRecordKey, row } = rec;
    const duplicate = recordsByKey.get(importRecordKey);
    const existing = existingIds.get(id);
    const existingKey = existingKeys.get(importRecordKey);
    const nativeMatch = matchesNativeExport(existing, rec);
    const existingKeyId = existingKey?.id;
    if (
      (duplicate && rec.explicitId && duplicate.id !== id) ||
      (keysById.has(id) && keysById.get(id) !== importRecordKey) ||
      (existingKeyId !== undefined && rec.explicitId && existingKeyId !== id) ||
      (existing && !nativeMatch && (existingKeyId !== id || existing.import_record_key === null))
    ) {
      invalidRows.push({ row, reason: `Conflicting identity mapping for id "${id}"` });
      continue;
    }
    if (existing && nativeMatch) existingKeys.set(importRecordKey, existing);
    keysById.set(id, importRecordKey);
    if (duplicate) {
      intraBatchDuplicateCount++;
      // Any explicit binding or disagreement in a duplicate group rules
      // out automatic identification of an old guessed scope.
      if (rec.projectScope || duplicate.projectGuess !== rec.projectGuess)
        duplicate.projectGuess = null;
      duplicate.sourceIds = [...new Set([...duplicate.sourceIds, ...rec.sourceIds])];
      continue;
    }
    recordsByKey.set(importRecordKey, rec);
    if (!rec.sourceSentAt) missingSourceSentAtCount++;
  }

  return {
    detectedFormat,
    totalRows: parsed.rows.length + parsed.invalid.length,
    filteredOutRows,
    invalidRows,
    records: [...recordsByKey.values()],
    existingKeys,
    overwriteProtected: options.overwriteProtected === true,
    reconcileProjectGuesses: options.reconcileProjectGuesses === true,
    intraBatchDuplicateCount,
    missingSourceSentAtCount,
  };
}

function buildDryRunSummary(plan: ParsedImportPlan): ImportDryRunResponse {
  const { existingKeys } = plan;
  const countsByTrack = { fact: 0, behavior: 0 };
  const countsByCategory: Record<string, number> = {};
  const counts = { create: 0, update: 0, unchanged: 0, protected_skip: 0 };
  const distinctPairs = new Set<string>();
  const distinctSources = new Set<string>();
  const sample: ImportPreviewItem[] = [];
  let projectGuessCount = 0;

  for (const rec of plan.records) {
    countsByTrack[rec.track]++;
    countsByCategory[rec.category] = (countsByCategory[rec.category] ?? 0) + 1;
    const decision = importedCardAction(
      existingKeys.get(rec.importRecordKey),
      rec,
      plan.overwriteProtected,
    );
    if (decision === "matching_guess") projectGuessCount++;
    const action =
      decision === "matching_guess"
        ? plan.reconcileProjectGuesses
          ? "update"
          : "unchanged"
        : decision;
    counts[action]++;

    for (const s of rec.sourceIds) {
      distinctPairs.add(`${rec.id}\0${s}`);
      distinctSources.add(s);
    }

    if (sample.length < 12) {
      sample.push({
        id: rec.id,
        importRecordKey: rec.importRecordKey,
        track: rec.track,
        category: rec.category,
        title: rec.title || rec.content.slice(0, 60),
        contentPreview: rec.content.length > 140 ? `${rec.content.slice(0, 140)}…` : rec.content,
        lineageCount: rec.sourceIds.length,
        action,
        missingSourceSentAt: rec.sourceSentAt === null,
      });
    }
  }

  const {
    create: newCount,
    update: updateCount,
    unchanged: unchangedCount,
    protected_skip: protectedSkipCount,
  } = counts;
  const warnings: string[] = [];
  if (plan.missingSourceSentAtCount > 0) {
    warnings.push(
      `${plan.missingSourceSentAtCount} record(s) have no original message timestamp (the observed date label will be used for display and fact recency).`,
    );
  }
  if (plan.invalidRows.length > 0) {
    warnings.push(`${plan.invalidRows.length} malformed row(s) will be skipped.`);
  }
  if (projectGuessCount)
    warnings.push(
      plan.reconcileProjectGuesses
        ? `Removing matching project restrictions makes ${projectGuessCount} ${projectGuessCount === 1 ? "card" : "cards"} available across projects.`
        : `Project restrictions match inferred names in this file for ${projectGuessCount} ${projectGuessCount === 1 ? "card" : "cards"}. Only remove restrictions inferred from the original archive.`,
    );
  if (updateCount)
    warnings.push(`${updateCount} existing card(s) have changes and will be updated.`);
  if (protectedSkipCount)
    warnings.push(
      `${protectedSkipCount} protected card(s) will be skipped to preserve manual edits.`,
    );
  if (unchangedCount)
    warnings.push(`${unchangedCount} existing card(s) are identical and will be left unchanged.`);

  return {
    detectedFormat: plan.detectedFormat,
    totalRows: plan.totalRows,
    validRows: plan.records.length,
    filteredOutRows: plan.filteredOutRows,
    invalidRows: plan.invalidRows.slice(0, 50),
    countsByTrack,
    countsByCategory,
    newCount,
    updateCount,
    unchangedCount,
    protectedSkipCount,
    ...(projectGuessCount && { projectGuessCount }),
    existingDuplicateCount: updateCount + unchangedCount + protectedSkipCount,
    intraBatchDuplicateCount: plan.intraBatchDuplicateCount,
    lineageEdgeCount: distinctPairs.size,
    distinctSourceCount: distinctSources.size,
    missingSourceSentAtCount: plan.missingSourceSentAtCount,
    warnings,
    sample,
  };
}

/** Preview Channel A import without writing anything to state/memory.db. */
export function dryRunImport(store: MemoryStore, req: ImportRequest): ImportDryRunResponse {
  const plan = parseImportPlan(store, req);
  return buildDryRunSummary(plan);
}

/** Commit idempotent Channel A import + lineage recording. */
export function commitImport(
  store: MemoryStore,
  req: ImportRequest,
): ImportCommitResponse & { affectedIds: string[] } {
  const plan = parseImportPlan(store, req);
  const dryRun = buildDryRunSummary(plan);
  const job = store.createJob("import", plan.records.length, {
    format: plan.detectedFormat,
    countsByTrack: dryRun.countsByTrack,
  });

  try {
    const result = store.commitImportedBatch(plan.records, {
      overwriteProtected: plan.overwriteProtected,
      reconcileProjectGuesses: plan.reconcileProjectGuesses,
    });
    store.updateJob(job.id, {
      status: "completed",
      processed: plan.records.length,
      failed: plan.invalidRows.length,
      detail: {
        format: plan.detectedFormat,
        created: result.created,
        updated: result.updated,
        unchanged: result.unchanged,
        protectedSkipped: result.protectedSkipped,
        lineageEdgesRecorded: result.lineageEdgesRecorded,
      },
    });
    return {
      ...dryRun,
      ...result,
      jobId: job.id,
      backfillJobId: null,
    };
  } catch (err) {
    store.updateJob(job.id, {
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
