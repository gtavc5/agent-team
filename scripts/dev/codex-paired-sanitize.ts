import { isIP } from "node:net";
import type { Entry, Header, Step } from "../../service/tests/snap/fixture.ts";
import { PAIRED_RECORD_CWD } from "../../service/tests/snap/fixture.ts";

export const SANITIZED_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
export const SANITIZED_CWD = PAIRED_RECORD_CWD;
export const SANITIZED_CODEX_HOME = "/tmp/capture-home";

const MAX_TEXT_CHARS = 32_768;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXEC_UUID_RE = /^exec-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const ROLLOUT_PATH_RE =
  /(?:(?:[A-Za-z]:\\+|\/)[^\s"'`=,;:()<>]*[/\\])?(?:sessions[/\\](?:\d{4}[/\\]\d{2}[/\\]\d{2}[/\\])?)?rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl/gi;

const BLOCKED_KEYS = new Set([
  "account",
  "email",
  "accountid",
  "account_id",
  "installationid",
  "installation_id",
  "servername",
  "server_name",
  "environmentid",
  "environment_id",
  "environments",
  "environment",
  "shell_snapshots",
  "shellsnapshots",
  "world_state",
  "worldstate",
  "encrypted_content",
  "encryptedcontent",
  "hostname",
  "host",
  "gitinfo",
  "git_info",
  "git",
  "apikey",
  "api_key",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "idtoken",
  "id_token",
  "authtoken",
  "auth_token",
  "sessiontoken",
  "session_token",
  "secret",
  "password",
  "authorization",
  "cookie",
  "cookies",
  "credentials",
]);

const ID_KEYS = new Set([
  "threadId",
  "thread_id",
  "sessionId",
  "session_id",
  "id",
  "turnId",
  "turn_id",
  "rootTurnId",
  "expectedTurnId",
  "callId",
  "call_id",
  "itemId",
  "responseId",
  "response_id",
  "agentThreadId",
  "senderThreadId",
  "forkedFromId",
  "forked_from_id",
  "parentThreadId",
  "parent_thread_id",
  "attachedToThreadId",
  "requestedThreadId",
  "generationId",
  "fileId",
  "revision",
  "clientId",
  "clientUserMessageId",
]);

const EMBEDDED_ID_KEYS = new Set([
  "threadId",
  "thread_id",
  "sessionId",
  "session_id",
  "turnId",
  "turn_id",
  "rootTurnId",
  "expectedTurnId",
  "callId",
  "call_id",
  "itemId",
  "responseId",
  "response_id",
  "agentThreadId",
  "senderThreadId",
  "forkedFromId",
  "forked_from_id",
  "parentThreadId",
  "parent_thread_id",
  "attachedToThreadId",
  "requestedThreadId",
]);

const ALLOWED_SENT_METHODS = new Set([
  "initialize",
  "initialized",
  "thread/start",
  "thread/resume",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
  "thread/compact/start",
  "thread/turns/list",
]);

const ALLOWED_FRAME_NOTIFICATIONS = new Set([
  "thread/started",
  "thread/status/changed",
  "thread/settings/updated",
  "thread/tokenUsage/updated",
  "thread/goal/cleared",
  "account/rateLimits/updated",
  "turn/started",
  "turn/completed",
  "turn/plan/updated",
  "turn/diff/updated",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "item/mcpToolCall/progress",
  "error",
  "warning",
]);

const ALLOWED_EVENT_MSG_TYPES = new Set([
  "token_count",
  "context_compacted",
  "thread_rolled_back",
  "user_message",
  "agent_message",
  "agent_reasoning",
  "item_started",
  "item_completed",
  "task_started",
  "task_complete",
  "turn_started",
  "turn_completed",
  "turn_aborted",
  "exec_command_begin",
  "exec_command_end",
  "dynamic_tool_call",
  "thread_settings_applied",
]);

const ALLOWED_RESPONSE_ITEM_TYPES = new Set([
  "additional_tools",
  "agent_message",
  "configuration_update",
  "message",
  "reasoning",
  "function_call",
  "custom_tool_call",
  "function_call_output",
  "custom_tool_call_output",
  "web_search_call",
  "image_generation_call",
  "compaction",
  "compaction_summary",
]);

const COMMON_WORDS = new Set([
  "user",
  "root",
  "test",
  "admin",
  "node",
  "codex",
  "panel",
  "alpha",
  "beta",
  "gamma",
  "local",
  "home",
  "work",
]);

export interface SanitizePairedInput {
  rpcEntries: Entry[];
  rolloutLines: unknown[];
  header: Header;
  anchorMs: number;
  cwd: string;
  hostHints?: {
    homedir?: string;
    tmpdir?: string;
    username?: string;
  };
}

export interface SanitizePairedResult {
  header: Header;
  rpcEntries: Entry[];
  rolloutLines: Record<string, unknown>[];
}

type JsonObj = Record<string, unknown>;

const isObj = (v: unknown): v is JsonObj =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const asArray = (v: unknown): unknown[] | null => (Array.isArray(v) ? (v as unknown[]) : null);

function isBlockedKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (BLOCKED_KEYS.has(lower)) return true;
  if (/^(?:creator_|git_)/i.test(key)) return true;
  return false;
}

function isSafeHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (
    /(?:^|\.)(?:localhost|test|example|invalid)$/.test(name) ||
    /(?:^|\.)example\.(?:com|net|org)$/.test(name)
  );
}

function isSafeIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const parts = ip.split(".").map(Number);
  if (parts.some((n) => n < 0 || n > 255)) return false;
  const [a, b, c] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function capText(s: string): string {
  return s.length > MAX_TEXT_CHARS
    ? `${s.slice(0, MAX_TEXT_CHARS)}…(+${s.length - MAX_TEXT_CHARS})`
    : s;
}

class SanitizerContext {
  readonly shiftMs: number;
  readonly shiftSec: number;
  private uuidSeq = 0;
  private readonly idMap = new Map<string, string>();
  private readonly prefixSeq = new Map<string, number>();
  private readonly cwdVariants: string[];
  private readonly homeVariants: string[];
  private readonly tmpVariants: string[];
  private readonly usernames: string[];
  private readonly allowedPrompts: ReadonlySet<string>;
  private readonly allowedDeveloperInstructions: ReadonlySet<string>;

  constructor(
    anchorMs: number,
    cwd: string,
    hostHints?: SanitizePairedInput["hostHints"],
    allowedPrompts?: Iterable<string>,
    allowedDeveloperInstructions?: Iterable<string>,
  ) {
    this.shiftMs = SANITIZED_EPOCH_MS - anchorMs;
    this.shiftSec = Math.round(this.shiftMs / 1000);
    this.allowedPrompts = new Set(
      [...(allowedPrompts ?? [])].map((s) => s.trim()).filter((s) => s.length > 0),
    );
    this.allowedDeveloperInstructions = new Set(
      [...(allowedDeveloperInstructions ?? [])].map((s) => s.trim()).filter((s) => s.length > 0),
    );
    this.cwdVariants = uniqueNonEmpty([
      cwd,
      cwd.replace(/\\/g, "/"),
      cwd.replace(/\//g, "\\"),
      cwd.startsWith("/private/var/") ? cwd.slice("/private".length) : undefined,
      cwd.startsWith("/var/") ? `/private${cwd}` : undefined,
    ]).sort((a, b) => b.length - a.length);
    this.homeVariants = uniqueNonEmpty([
      hostHints?.homedir,
      hostHints?.homedir?.replace(/\\/g, "/"),
      hostHints?.homedir?.replace(/\//g, "\\"),
    ]).sort((a, b) => b.length - a.length);
    this.tmpVariants = uniqueNonEmpty([
      hostHints?.tmpdir,
      hostHints?.tmpdir?.replace(/\\/g, "/"),
    ]).sort((a, b) => b.length - a.length);
    const uname = hostHints?.username?.trim();
    this.usernames =
      uname && uname.length >= 4 && !COMMON_WORDS.has(uname.toLowerCase()) ? [uname] : [];
  }

  sanitizeInstructionText(raw: string, placeholder: string): string {
    return this.allowedDeveloperInstructions.has(raw.trim())
      ? this.sanitizeString(raw)
      : placeholder;
  }

  sanitizeUserText(raw: string): string {
    return this.allowedPrompts.has(raw.trim())
      ? this.sanitizeString(raw)
      : "Host context placeholder.";
  }

  private nextUuid(): string {
    this.uuidSeq += 1;
    return `00000000-0000-4000-8000-${String(this.uuidSeq).padStart(12, "0")}`;
  }

  mapUuid(raw: string): string {
    const existing = this.idMap.get(raw);
    if (existing) return existing;
    const mapped = this.nextUuid();
    this.idMap.set(raw, mapped);
    return mapped;
  }

  mapId(raw: string, fallbackPrefix = "id"): string {
    if (!raw) return raw;
    if (/^steer-\d+$/.test(raw)) return raw;
    const existing = this.idMap.get(raw);
    if (existing) return existing;
    if (UUID_RE.test(raw)) return this.mapUuid(raw);
    const execMatch = EXEC_UUID_RE.exec(raw);
    if (execMatch) {
      const mapped = `exec-${this.mapUuid(execMatch[1])}`;
      this.idMap.set(raw, mapped);
      return mapped;
    }
    const pMatch = /^(call|msg|rs|fc|resp|turn|item|thread)_/.exec(raw);
    const prefix = pMatch ? `${pMatch[1]}_` : `${fallbackPrefix}_`;
    const n = (this.prefixSeq.get(prefix) ?? 0) + 1;
    this.prefixSeq.set(prefix, n);
    const mapped = `${prefix}${String(n).padStart(4, "0")}`;
    this.idMap.set(raw, mapped);
    return mapped;
  }

  shiftTimestampMs(ms: number): number {
    return Number.isFinite(ms) ? ms + this.shiftMs : ms;
  }

  shiftTimestampSec(sec: number): number {
    return Number.isFinite(sec) ? sec + this.shiftSec : sec;
  }

  shiftIso(iso: string): string {
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) return iso;
    return new Date(parsed + this.shiftMs).toISOString();
  }

  sanitizePath(raw: string): string {
    if (ROLLOUT_PATH_RE.test(raw)) {
      ROLLOUT_PATH_RE.lastIndex = 0;
      return raw.replace(ROLLOUT_PATH_RE, (_m, uuid: string) => {
        const mapped = this.mapUuid(uuid);
        return `${SANITIZED_CODEX_HOME}/sessions/2026/01/01/rollout-2026-01-01T00-00-00-${mapped}.jsonl`;
      });
    }
    ROLLOUT_PATH_RE.lastIndex = 0;
    return this.sanitizeString(raw, "path");
  }

  sanitizeString(value: string, key = ""): string {
    if (!value) return value;

    // 1. Base64 data URIs and payload blobs.
    let out = value.replace(/data:image\/[^,\s"'`]+;base64,[A-Za-z0-9+/=_-]+/gi, "[image]");
    if (
      (key === "data" || key === "result") &&
      out.length > 100 &&
      /^[A-Za-z0-9+/=_-]+$/.test(out)
    ) {
      return `<base64 ${out.length}>`;
    }
    if (out.length > 500 && /^[A-Za-z0-9+/=_-]+$/.test(out)) {
      return `<base64 ${out.length}>`;
    }

    // 2. Embedded JSON inspection (objects or arrays serialized as strings).
    const trimmed = out.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object") {
          return capText(JSON.stringify(this.sanitizeFreeformValue(parsed, "")));
        }
      } catch {
        // Not valid JSON; sanitize as plain text below.
      }
    }

    // 3. Rollout paths embedded in text.
    out = out.replace(ROLLOUT_PATH_RE, (_m, uuid: string) => {
      const mapped = this.mapUuid(uuid);
      return `${SANITIZED_CODEX_HOME}/sessions/2026/01/01/rollout-2026-01-01T00-00-00-${mapped}.jsonl`;
    });

    // 4. Exact cwd, codexHome, homedir, tmpdir, and generic host paths.
    for (const v of this.cwdVariants) {
      out = out.replaceAll(v, SANITIZED_CWD);
    }
    for (const h of this.homeVariants) {
      out = out.replaceAll(`${h}/.codex`, SANITIZED_CODEX_HOME);
      out = out.replaceAll(`${h}\\.codex`, SANITIZED_CODEX_HOME);
      out = out.replaceAll(h, "/tmp/user");
    }
    for (const t of this.tmpVariants) {
      out = out.replaceAll(t, "/tmp/yaat-tmp");
    }
    out = out.replace(/\/(?:Users|home)\/[^/\s"'`\\,;:)>]+(?:\/\.codex)?/gi, (m) =>
      m.toLowerCase().endsWith("/.codex") ? SANITIZED_CODEX_HOME : "/tmp/user",
    );
    out = out.replace(/[A-Za-z]:\\+Users\\+[^\\\s"'`,;:)>]+(?:\\+\.codex)?/gi, (m) =>
      m.toLowerCase().endsWith(".codex") ? SANITIZED_CODEX_HOME : "/tmp/user",
    );
    out = out.replace(/\/(?:private\/)?var\/folders\/[^\s"'`,;:)>]+/gi, "/tmp/yaat-tmp");

    for (const uname of this.usernames) {
      out = out.replace(new RegExp(`\\b${escapeRegExp(uname)}\\b`, "g"), "user");
    }

    // 5. Credentials, keys, bearer tokens.
    out = out.replace(
      /-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^\r\n]*PRIVATE KEY-----/g,
      "<redacted-private-key>",
    );
    out = out.replace(/BEGIN [^\r\n]*PRIVATE KEY/g, "<redacted-private-key>");
    out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g, "<redacted-key>");
    out = out.replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}\b/g, "<redacted-key>");
    out = out.replace(/\bAIza[A-Za-z0-9_-]{8,}\b/g, "<redacted-key>");
    out = out.replace(/\bya29\.[A-Za-z0-9._-]{8,}\b/g, "<redacted-key>");
    out = out.replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, "Bearer <redacted>");

    // 6. Emails, public IPs, private URLs.
    out = out.replace(/[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g, (m, domain: string) =>
      isSafeHost(domain) ? m : "user@example.com",
    );
    out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (ip) => (isSafeIPv4(ip) ? ip : "192.0.2.1"));
    out = out.replace(/(?<![\w:])[\da-f]*(?::[\da-f]*){2,}(?![\w:])/gi, (addr) =>
      isIP(addr) === 6 && !/^(?:2001:db8:|::1$|f[cd])/i.test(addr) ? "2001:db8::1" : addr,
    );
    out = out.replace(
      /\b(https?|wss?|ssh):\/\/(?:[^\s/@]+@)?([\w.-]+)((?::\d+)?(?:\/[^\s"'`<>)]*)?)/gi,
      (m, scheme: string, host: string, rest: string) => {
        if (isIP(host) || isSafeHost(host)) return m;
        return `${scheme}://api.synthetic.test${rest}`;
      },
    );

    // 7. Known long IDs appearing in free text.
    for (const [rawId, mappedId] of this.idMap) {
      if (rawId.length >= 8 && out.includes(rawId)) {
        out = out.replaceAll(rawId, mappedId);
      }
    }

    return capText(out);
  }

  /** Sanitize arbitrary JSON structures (tool arguments, JSON Schema, embedded JSON). */
  sanitizeFreeformValue(value: unknown, key = ""): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value === "string") {
      if (EMBEDDED_ID_KEYS.has(key)) return this.mapId(value);
      if (this.idMap.has(value)) return this.idMap.get(value)!;
      return this.sanitizeString(value, key);
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.sanitizeFreeformValue(item, ""));
    }
    if (isObj(value)) {
      const out: JsonObj = {};
      for (const [k, v] of Object.entries(value)) {
        if (isBlockedKey(k)) continue;
        const mappedKey = this.idMap.get(k) ?? (UUID_RE.test(k) ? this.mapUuid(k) : k);
        out[mappedKey] = this.sanitizeFreeformValue(v, k);
      }
      return out;
    }
    return value;
  }

  /** Copy only allowlisted keys from `src`, transforming each with `spec`. */
  pick<K extends string>(src: JsonObj, spec: Partial<Record<K, (v: unknown) => unknown>>): JsonObj {
    const out: JsonObj = {};
    for (const [k, fn] of Object.entries(spec) as Array<[string, (v: unknown) => unknown]>) {
      if (!Object.hasOwn(src, k) || isBlockedKey(k)) continue;
      const v = fn(src[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
}

function uniqueNonEmpty(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((v): v is string => typeof v === "string" && v.length > 0))];
}

function sanitizeJsonSchema(ctx: SanitizerContext, schema: unknown): unknown {
  if (!isObj(schema)) return ctx.sanitizeFreeformValue(schema);
  return ctx.sanitizeFreeformValue(schema);
}

function sanitizeDynamicToolList(
  ctx: SanitizerContext,
  list: unknown,
  inPanelNamespace = false,
): unknown {
  const items = asArray(list);
  if (!items) return undefined;
  return items.map((entry) => {
    if (!isObj(entry)) return entry;
    const isPanel = inPanelNamespace || entry.name === "panel";
    return ctx.pick(entry, {
      type: (v) => (typeof v === "string" ? v : undefined),
      name: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : undefined),
      description: (v) => {
        if (typeof v !== "string") return undefined;
        if (!isPanel && v.length > 200) return "Built-in tool description placeholder.";
        return ctx.sanitizeString(v);
      },
      inputSchema: (v) => sanitizeJsonSchema(ctx, v),
      outputSchema: (v) => sanitizeJsonSchema(ctx, v),
      format: (v) => ctx.sanitizeFreeformValue(v),
      deferLoading: (v) => (typeof v === "boolean" ? v : undefined),
      tools: (v) => sanitizeDynamicToolList(ctx, v, isPanel),
    });
  });
}

function sanitizeThreadObj(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return undefined;
  return ctx.pick(raw, {
    id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    sessionId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    forkedFromId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    parentThreadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    attachedToThreadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    preview: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    ephemeral: (v) => v,
    historyMode: (v) => v,
    modelProvider: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    model: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    reasoningEffort: (v) => v,
    createdAt: (v) => (typeof v === "number" ? ctx.shiftTimestampSec(v) : v),
    updatedAt: (v) => (typeof v === "number" ? ctx.shiftTimestampSec(v) : v),
    recencyAt: (v) => (typeof v === "number" ? ctx.shiftTimestampSec(v) : v),
    status: (v) => sanitizeStatusObj(ctx, v),
    path: (v) => (typeof v === "string" ? ctx.sanitizePath(v) : v),
    cwd: (v) => (typeof v === "string" ? SANITIZED_CWD : v),
    cliVersion: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    originator: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    source: (v) => ctx.sanitizeFreeformValue(v),
    canAcceptDirectInput: (v) => v,
    threadSource: (v) => ctx.sanitizeFreeformValue(v),
    turns: (v) => {
      const arr = asArray(v);
      return arr ? arr.map((t) => sanitizeTurnObj(ctx, t)) : v;
    },
  });
}

function sanitizeStatusObj(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    type: (v) => v,
    activeFlags: (v) => (Array.isArray(v) ? v : undefined),
    message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
  });
}

function sanitizeErrorObj(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    code: (v) => v,
    message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    codexErrorInfo: (v) => ctx.sanitizeFreeformValue(v),
    additionalDetails: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
  });
}

function sanitizeRpcItem(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  const out = ctx.pick(raw, {
    id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    type: (v) => v,
    status: (v) => v,
    startedAtMs: (v) => (typeof v === "number" ? ctx.shiftTimestampMs(v) : v),
    completedAtMs: (v) => (typeof v === "number" ? ctx.shiftTimestampMs(v) : v),
    durationMs: (v) => v,
    clientId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    content: (v) => {
      const arr = asArray(v);
      if (arr) {
        return arr.map((item) =>
          typeof item === "string"
            ? ctx.sanitizeString(item)
            : isObj(item)
              ? sanitizeContentBlock(ctx, item)
              : item,
        );
      }
      return typeof v === "string" ? ctx.sanitizeString(v) : v;
    },
    text: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    phase: (v) => v,
    questions: (v) => ctx.sanitizeFreeformValue(v),
    summary: (v) => {
      const arr = asArray(v);
      if (arr) {
        return arr.map((s) =>
          typeof s === "string" ? ctx.sanitizeString(s) : ctx.sanitizeFreeformValue(s),
        );
      }
      return typeof v === "string" ? ctx.sanitizeString(v) : v;
    },
    command: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    commandActions: (v) => {
      const arr = asArray(v);
      return arr
        ? arr.map((a) =>
            isObj(a)
              ? ctx.pick(a, {
                  type: (x) => x,
                  command: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                  path: (x) => (typeof x === "string" ? ctx.sanitizePath(x) : x),
                  name: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                })
              : a,
          )
        : v;
    },
    cwd: (v) => (typeof v === "string" ? SANITIZED_CWD : v),
    source: (v) => v,
    aggregatedOutput: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    exitCode: (v) => v,
    changes: (v) => {
      const arr = asArray(v);
      if (arr) {
        return arr.map((c) =>
          isObj(c)
            ? ctx.pick(c, {
                path: (x) => (typeof x === "string" ? ctx.sanitizePath(x) : x),
                kind: (x) => ctx.sanitizeFreeformValue(x),
                diff: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
              })
            : c,
        );
      }
      if (isObj(v)) {
        const out: JsonObj = {};
        for (const [k, val] of Object.entries(v)) {
          out[ctx.sanitizePath(k)] = ctx.sanitizeFreeformValue(val);
        }
        return out;
      }
      return v;
    },
    server: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    tool: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    namespace: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    arguments: (v) => ctx.sanitizeFreeformValue(v),
    result: (v) => {
      if (typeof v === "string") return ctx.sanitizeString(v, "result");
      if (!isObj(v)) return ctx.sanitizeFreeformValue(v);
      return ctx.pick(v, {
        content: (x) => ctx.sanitizeFreeformValue(x),
        structuredContent: (x) => ctx.sanitizeFreeformValue(x),
      });
    },
    error: (v) => sanitizeErrorObj(ctx, v),
    contentItems: (v) => {
      const arr = asArray(v);
      return arr
        ? arr.map((ci) =>
            isObj(ci)
              ? ctx.pick(ci, {
                  type: (x) => x,
                  text: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                })
              : ci,
          )
        : v;
    },
    success: (v) => v,
    senderThreadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    receiverThreadIds: (v) => {
      const arr = asArray(v);
      return arr ? arr.map((id) => (typeof id === "string" ? ctx.mapId(id) : id)) : v;
    },
    prompt: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    model: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    reasoningEffort: (v) => v,
    agentsStates: (v) => {
      if (!isObj(v)) return v;
      const mapped: JsonObj = {};
      for (const [tid, st] of Object.entries(v)) {
        mapped[ctx.mapId(tid)] = isObj(st)
          ? ctx.pick(st, {
              status: (x) => x,
              message: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
            })
          : ctx.sanitizeFreeformValue(st);
      }
      return mapped;
    },
    kind: (v) => v,
    agentThreadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    agentPath: (v) => (typeof v === "string" ? ctx.sanitizePath(v) : v),
    query: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    path: (v) => (typeof v === "string" ? ctx.sanitizePath(v) : v),
    revisedPrompt: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    transparentBackground: (v) => v,
    failure: (v) =>
      isObj(v)
        ? ctx.pick(v, {
            type: (x) => x,
            limitId: (x) => x,
            resetsAt: (x) => (typeof x === "number" ? ctx.shiftTimestampSec(x) : x),
          })
        : v,
    savedPath: (v) => (typeof v === "string" ? ctx.sanitizePath(v) : v),
    inputImages: (v) => {
      const arr = asArray(v);
      return arr
        ? arr.map((img) =>
            isObj(img)
              ? ctx.pick(img, {
                  path: (x) => (typeof x === "string" ? ctx.sanitizePath(x) : x),
                  sha256: (x) => x,
                })
              : img,
          )
        : v;
    },
    generationId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    fileId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
  });
  return out;
}

function sanitizeContentBlock(
  ctx: SanitizerContext,
  block: JsonObj,
  sanitizeText: (s: string) => string = (s) => ctx.sanitizeString(s),
): JsonObj {
  return ctx.pick(block, {
    type: (v) => v,
    text: (v) => (typeof v === "string" ? sanitizeText(v) : v),
    text_elements: (v) => ctx.sanitizeFreeformValue(v),
    url: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    path: (v) => (typeof v === "string" ? ctx.sanitizePath(v) : v),
    image_url: (v) =>
      typeof v === "string"
        ? ctx.sanitizeString(v)
        : isObj(v)
          ? ctx.pick(v, {
              url: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
              detail: (x) => x,
            })
          : v,
    detail: (v) => v,
  });
}

function sanitizeTurnObj(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    rootTurnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    items: (v) => {
      const arr = asArray(v);
      return arr ? arr.map((item) => sanitizeRpcItem(ctx, item)) : v;
    },
    itemsView: (v) => v,
    status: (v) => v,
    error: (v) => sanitizeErrorObj(ctx, v),
    startedAt: (v) => (typeof v === "number" ? ctx.shiftTimestampSec(v) : v),
    completedAt: (v) => (typeof v === "number" ? ctx.shiftTimestampSec(v) : v),
    durationMs: (v) => v,
  });
}

function sanitizeTokenBreakdown(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    totalTokens: (v) => v,
    inputTokens: (v) => v,
    cachedInputTokens: (v) => v,
    cacheWriteInputTokens: (v) => v,
    outputTokens: (v) => v,
    reasoningOutputTokens: (v) => v,
  });
}

function sanitizeRateLimitWindow(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    usedPercent: (v) => v,
    windowDurationMins: (v) => v,
    resetsAt: (v) => (typeof v === "number" ? ctx.shiftTimestampSec(v) : v),
  });
}

function sanitizeRpcParams(ctx: SanitizerContext, method: string, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  switch (method) {
    case "initialize":
      return ctx.pick(raw, {
        clientInfo: (v) => (isObj(v) ? ctx.pick(v, { name: (x) => x, version: (x) => x }) : v),
        capabilities: (v) =>
          isObj(v) ? ctx.pick(v, { experimentalApi: (x) => x, requestAttestation: (x) => x }) : v,
      });
    case "thread/start":
    case "thread/resume":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        cwd: (v) => (typeof v === "string" ? SANITIZED_CWD : v),
        model: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        sandbox: (v) => v,
        approvalPolicy: (v) => v,
        serviceTier: (v) => v,
        excludeTurns: (v) => v,
        developerInstructions: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        config: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                model_context_window: (x) => x,
                "features.apps": (x) => x,
                "features.sleep_tool": (x) => x,
              })
            : v,
        dynamicTools: (v) => sanitizeDynamicToolList(ctx, v),
      });
    case "turn/start":
    case "turn/steer":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        expectedTurnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        clientUserMessageId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        input: (v) => {
          const arr = asArray(v);
          return arr
            ? arr.map((item) => (isObj(item) ? sanitizeContentBlock(ctx, item) : item))
            : v;
        },
        model: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        summary: (v) => v,
        effort: (v) => v,
        serviceTier: (v) => v,
        serviceTierForTurn: (v) => v,
      });
    case "turn/interrupt":
    case "thread/compact/start":
    case "thread/turns/list":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        limit: (v) => v,
        itemsView: (v) => v,
      });
    case "item/tool/call":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        callId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        namespace: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        tool: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        arguments: (v) => ctx.sanitizeFreeformValue(v),
      });
    case "thread/started":
      return ctx.pick(raw, { thread: (v) => sanitizeThreadObj(ctx, v) });
    case "thread/status/changed":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        status: (v) => sanitizeStatusObj(ctx, v),
      });
    case "thread/settings/updated":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        threadSettings: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                cwd: (x) => (typeof x === "string" ? SANITIZED_CWD : x),
                approvalPolicy: (x) => x,
                approvalsReviewer: (x) => x,
                sandboxPolicy: (x) => sanitizeSandboxPolicy(ctx, x),
                model: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                modelProvider: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                serviceTier: (x) => x,
                effort: (x) => x,
                summary: (x) => x,
                collaborationMode: (x) => sanitizeCollaborationMode(ctx, x),
                multiAgentMode: (x) => x,
                personality: (x) => x,
              })
            : v,
      });
    case "thread/tokenUsage/updated":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        tokenUsage: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                total: (x) => sanitizeTokenBreakdown(ctx, x),
                last: (x) => sanitizeTokenBreakdown(ctx, x),
                modelContextWindow: (x) => x,
              })
            : v,
      });
    case "thread/goal/cleared":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
      });
    case "account/rateLimits/updated":
      return ctx.pick(raw, {
        rateLimits: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                limitId: (x) => x,
                limitName: (x) => x,
                normalModelSlug: (x) => x,
                primary: (x) => sanitizeRateLimitWindow(ctx, x),
                secondary: (x) => sanitizeRateLimitWindow(ctx, x),
                planType: (x) => x,
                rateLimitReachedType: (x) => x,
              })
            : v,
      });
    case "turn/started":
    case "turn/completed":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turn: (v) => sanitizeTurnObj(ctx, v),
      });
    case "turn/plan/updated":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        plan: (v) => {
          const arr = asArray(v);
          return arr
            ? arr.map((p) =>
                isObj(p)
                  ? ctx.pick(p, {
                      step: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                      status: (x) => x,
                    })
                  : p,
              )
            : v;
        },
      });
    case "turn/diff/updated":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        diff: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
      });
    case "item/started":
    case "item/completed":
      return ctx.pick(raw, {
        item: (v) => sanitizeRpcItem(ctx, v),
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        startedAtMs: (v) => (typeof v === "number" ? ctx.shiftTimestampMs(v) : v),
        completedAtMs: (v) => (typeof v === "number" ? ctx.shiftTimestampMs(v) : v),
        contentTokenCount: (v) => v,
      });
    case "item/agentMessage/delta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        itemId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        delta: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        summaryIndex: (v) => v,
        contentIndex: (v) => v,
      });
    case "item/fileChange/patchUpdated":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        itemId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        patch: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
      });
    case "item/mcpToolCall/progress":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        itemId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        progress: (v) => v,
        total: (v) => v,
      });
    case "error":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        willRetry: (v) => v,
        error: (v) => sanitizeErrorObj(ctx, v),
      });
    case "warning":
      return ctx.pick(raw, {
        threadId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
      });
    default:
      return undefined;
  }
}

function sanitizeSandboxPolicy(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    type: (v) => v,
    network_access: (v) => v,
    networkAccess: (v) => v,
    writable_roots: (v) => {
      const arr = asArray(v);
      return arr ? arr.map((p) => (typeof p === "string" ? ctx.sanitizePath(p) : p)) : v;
    },
    writableRoots: (v) => {
      const arr = asArray(v);
      return arr ? arr.map((p) => (typeof p === "string" ? ctx.sanitizePath(p) : p)) : v;
    },
  });
}

function sanitizeCollaborationMode(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    mode: (v) => v,
    settings: (v) =>
      isObj(v)
        ? ctx.pick(v, {
            model: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
            reasoning_effort: (x) => x,
            developer_instructions: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
          })
        : v,
  });
}

function sanitizeRpcResult(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    // initialize result
    userAgent: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    codexHome: () => SANITIZED_CODEX_HOME,
    platformFamily: (v) => v,
    platformOs: (v) => v,
    // thread/start & thread/resume result
    thread: (v) => sanitizeThreadObj(ctx, v),
    model: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    modelProvider: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    serviceTier: (v) => v,
    cwd: (v) => (typeof v === "string" ? SANITIZED_CWD : v),
    runtimeWorkspaceRoots: (v) => {
      const arr = asArray(v);
      return arr ? arr.map((p) => (typeof p === "string" ? SANITIZED_CWD : p)) : v;
    },
    instructionSources: () => undefined,
    approvalPolicy: (v) => v,
    approvalsReviewer: (v) => v,
    sandbox: (v) => sanitizeSandboxPolicy(ctx, v),
    reasoningEffort: (v) => v,
    multiAgentMode: (v) => v,
    turnsBackwardsCursor: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    itemsBackwardsCursor: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
    // turn/start & turn/steer result
    turn: (v) => sanitizeTurnObj(ctx, v),
    turnId: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
    // thread/turns/list result
    data: (v) => {
      const arr = asArray(v);
      return arr ? arr.map((t) => sanitizeTurnObj(ctx, t)) : v;
    },
    // item/tool/call reply
    contentItems: (v) => {
      const arr = asArray(v);
      return arr
        ? arr.map((ci) =>
            isObj(ci)
              ? ctx.pick(ci, {
                  type: (x) => x,
                  text: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                })
              : ci,
          )
        : v;
    },
    success: (v) => v,
  });
}

function sanitizeRpcMessage(
  ctx: SanitizerContext,
  raw: unknown,
  direction: "sent" | "frame",
): JsonObj | null {
  if (!isObj(raw)) return null;
  const method = typeof raw.method === "string" ? raw.method : undefined;
  const hasId = raw.id !== undefined && raw.id !== null;
  if (direction === "sent") {
    if (method && !ALLOWED_SENT_METHODS.has(method)) return null;
    if (!method && !hasId) return null;
  } else {
    if (method) {
      const allowedRequest = method === "item/tool/call" && hasId;
      if (!allowedRequest && !ALLOWED_FRAME_NOTIFICATIONS.has(method)) return null;
    } else if (!hasId) {
      return null;
    }
  }

  return ctx.pick(raw, {
    id: (v) => v,
    method: (v) => v,
    emittedAtMs: (v) => (typeof v === "number" ? ctx.shiftTimestampMs(v) : v),
    params: (v) => (method ? sanitizeRpcParams(ctx, method, v) : undefined),
    result: (v) => sanitizeRpcResult(ctx, v),
    error: (v) => sanitizeErrorObj(ctx, v),
  });
}

function sanitizeStep(ctx: SanitizerContext, raw: Step & { i: number }): Step & { i: number } {
  const base = { i: raw.i, op: raw.op } as JsonObj;
  if ("text" in raw && typeof raw.text === "string") base.text = ctx.sanitizeString(raw.text);
  if ("requeued" in raw && raw.requeued !== undefined) base.requeued = raw.requeued;
  if ("for" in raw && raw.for !== undefined) base.for = ctx.sanitizeFreeformValue(raw.for);
  if ("model" in raw && typeof raw.model === "string") base.model = raw.model;
  if ("effort" in raw && typeof raw.effort === "string") base.effort = raw.effort;
  if ("level" in raw && typeof raw.level === "string") base.level = raw.level;
  if ("seed" in raw && typeof raw.seed === "number") base.seed = raw.seed;
  if ("requestId" in raw && typeof raw.requestId === "string") base.requestId = raw.requestId;
  if ("confirmed" in raw && typeof raw.confirmed === "boolean") base.confirmed = raw.confirmed;
  if ("callId" in raw && typeof raw.callId === "string") base.callId = ctx.mapId(raw.callId);
  if ("name" in raw && typeof raw.name === "string") base.name = raw.name;
  return base as unknown as Step & { i: number };
}

function sanitizeRolloutUsage(ctx: SanitizerContext, raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return ctx.pick(raw, {
    input_tokens: (v) => v,
    cached_input_tokens: (v) => v,
    cache_write_input_tokens: (v) => v,
    output_tokens: (v) => v,
    reasoning_output_tokens: (v) => v,
    total_tokens: (v) => v,
  });
}

function sanitizeResponseItemPayload(ctx: SanitizerContext, p: JsonObj): JsonObj | null {
  const type = typeof p.type === "string" ? p.type : "";
  if (!ALLOWED_RESPONSE_ITEM_TYPES.has(type)) return null;
  switch (type) {
    case "additional_tools":
      return ctx.pick(p, {
        type: (v) => v,
        role: (v) => v,
        tools: (v) => sanitizeDynamicToolList(ctx, v),
      });
    case "configuration_update":
      return ctx.pick(p, {
        type: (v) => v,
        reasoning: (v) => (isObj(v) ? ctx.pick(v, { effort: (x) => x, summary: (x) => x }) : v),
      });
    case "agent_message":
    case "message": {
      const role = typeof p.role === "string" ? p.role : "";
      const sanitizeText =
        role === "developer" || role === "system"
          ? (s: string) => ctx.sanitizeInstructionText(s, "Developer instructions placeholder.")
          : role === "user"
            ? (s: string) => ctx.sanitizeUserText(s)
            : (s: string) => ctx.sanitizeString(s);
      return ctx.pick(p, {
        type: (v) => v,
        id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        role: (v) => v,
        phase: (v) => v,
        content: (v) => {
          const arr = asArray(v);
          if (arr) {
            return arr.map((b) => (isObj(b) ? sanitizeContentBlock(ctx, b, sanitizeText) : b));
          }
          return typeof v === "string" ? sanitizeText(v) : v;
        },
      });
    }
    case "reasoning":
      return ctx.pick(p, {
        type: (v) => v,
        id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        summary: (v) => {
          const arr = asArray(v);
          return arr
            ? arr.map((b) =>
                isObj(b)
                  ? sanitizeContentBlock(ctx, b)
                  : typeof b === "string"
                    ? ctx.sanitizeString(b)
                    : b,
              )
            : v;
        },
        content: (v) => {
          const arr = asArray(v);
          return arr
            ? arr.map((b) =>
                isObj(b)
                  ? sanitizeContentBlock(ctx, b)
                  : typeof b === "string"
                    ? ctx.sanitizeString(b)
                    : b,
              )
            : v;
        },
      });
    case "function_call":
    case "custom_tool_call":
      return ctx.pick(p, {
        type: (v) => v,
        id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        call_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        name: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        namespace: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        arguments: (v) => ctx.sanitizeFreeformValue(v),
        input: (v) => ctx.sanitizeFreeformValue(v),
      });
    case "function_call_output":
    case "custom_tool_call_output":
      return ctx.pick(p, {
        type: (v) => v,
        call_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        output: (v) => {
          const arr = asArray(v);
          if (arr) {
            return arr.map((b) =>
              isObj(b)
                ? sanitizeContentBlock(ctx, b)
                : typeof b === "string"
                  ? ctx.sanitizeString(b)
                  : b,
            );
          }
          return typeof v === "string" ? ctx.sanitizeString(v) : ctx.sanitizeFreeformValue(v);
        },
      });
    case "web_search_call":
      return ctx.pick(p, {
        type: (v) => v,
        id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        status: (v) => v,
        action: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                type: (x) => x,
                query: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
              })
            : v,
      });
    case "image_generation_call":
      return ctx.pick(p, {
        type: (v) => v,
        id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        status: (v) => v,
        revised_prompt: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        result: (v) => (typeof v === "string" ? ctx.sanitizeString(v, "result") : v),
      });
    case "compaction":
    case "compaction_summary":
      return ctx.pick(p, {
        type: (v) => v,
        id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        summary: (v) => ctx.sanitizeFreeformValue(v),
        content: (v) => ctx.sanitizeFreeformValue(v),
        text: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
      });
    default:
      return null;
  }
}

function sanitizeEventMsgPayload(ctx: SanitizerContext, p: JsonObj): JsonObj | null {
  const type = typeof p.type === "string" ? p.type : "";
  if (!ALLOWED_EVENT_MSG_TYPES.has(type)) return null;
  switch (type) {
    case "token_count":
      return ctx.pick(p, {
        type: (v) => v,
        info: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                total_token_usage: (x) => sanitizeRolloutUsage(ctx, x),
                last_token_usage: (x) => sanitizeRolloutUsage(ctx, x),
                model_context_window: (x) => x,
              })
            : v,
        rate_limits: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                limit_id: (x) => x,
                limit_name: (x) => x,
                plan_type: (x) => x,
                primary: (x) =>
                  isObj(x)
                    ? ctx.pick(x, {
                        used_percent: (y) => y,
                        window_minutes: (y) => y,
                        resets_at: (y) => (typeof y === "number" ? ctx.shiftTimestampSec(y) : y),
                      })
                    : x,
                secondary: (x) =>
                  isObj(x)
                    ? ctx.pick(x, {
                        used_percent: (y) => y,
                        window_minutes: (y) => y,
                        resets_at: (y) => (typeof y === "number" ? ctx.shiftTimestampSec(y) : y),
                      })
                    : x,
              })
            : v,
      });
    case "context_compacted":
      return ctx.pick(p, {
        type: (v) => v,
        turn_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        summary: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        tokens_before: (v) => v,
        tokens_after: (v) => v,
      });
    case "thread_rolled_back":
      return ctx.pick(p, {
        type: (v) => v,
        num_turns: (v) => v,
        turn_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
      });
    case "item_started":
    case "item_completed":
      return ctx.pick(p, {
        type: (v) => v,
        thread_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turn_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        started_at_ms: (v) => (typeof v === "number" ? ctx.shiftTimestampMs(v) : v),
        completed_at_ms: (v) => (typeof v === "number" ? ctx.shiftTimestampMs(v) : v),
        item: (v) => sanitizeRpcItem(ctx, v),
      });
    case "thread_settings_applied":
      return ctx.pick(p, {
        type: (v) => v,
        thread_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        thread_settings: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                model: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                effort: (x) => x,
                model_provider: (x) => (typeof x === "string" ? ctx.sanitizeString(x) : x),
                summary: (x) => x,
              })
            : v,
      });
    case "user_message":
      return ctx.pick(p, {
        type: (v) => v,
        message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        images: (v) => ctx.sanitizeFreeformValue(v),
        local_images: (v) => {
          const arr = asArray(v);
          return arr ? arr.map((x) => (typeof x === "string" ? ctx.sanitizePath(x) : x)) : v;
        },
        text_elements: (v) => ctx.sanitizeFreeformValue(v),
      });
    case "agent_message":
      return ctx.pick(p, {
        type: (v) => v,
        message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        phase: (v) => v,
      });
    case "agent_reasoning":
      return ctx.pick(p, {
        type: (v) => v,
        text: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
      });
    case "task_started":
    case "task_complete":
    case "turn_started":
    case "turn_completed":
    case "turn_aborted":
      return ctx.pick(p, {
        type: (v) => v,
        thread_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turn_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        reason: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        last_agent_message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        model_context_window: (v) => v,
        collaboration_mode_kind: (v) => v,
      });
    case "exec_command_begin":
    case "exec_command_end":
    case "dynamic_tool_call":
      return ctx.pick(p, {
        type: (v) => v,
        call_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turn_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        command: (v) => ctx.sanitizeFreeformValue(v),
        cwd: (v) => (typeof v === "string" ? SANITIZED_CWD : v),
        exit_code: (v) => v,
        duration: (v) => v,
        stdout: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        stderr: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        formatted_output: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        aggregated_output: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        status: (v) => v,
        tool: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        namespace: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        arguments: (v) => ctx.sanitizeFreeformValue(v),
        content_items: (v) => ctx.sanitizeFreeformValue(v),
        success: (v) => v,
      });
    default:
      return null;
  }
}

function sanitizeRolloutRow(ctx: SanitizerContext, raw: unknown): JsonObj | null {
  if (!isObj(raw) || typeof raw.type !== "string" || !isObj(raw.payload)) return null;
  const p = raw.payload;
  let payload: JsonObj | null = null;
  switch (raw.type) {
    case "session_meta":
      payload = ctx.pick(p, {
        id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        session_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        forked_from_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        parent_thread_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        timestamp: (v) => (typeof v === "string" ? ctx.shiftIso(v) : v),
        cli_version: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        model_provider: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        model: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        cwd: (v) => (typeof v === "string" ? SANITIZED_CWD : v),
        originator: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        source: (v) => sanitizeSessionMetaSource(ctx, v),
        base_instructions: (v) =>
          isObj(v)
            ? ctx.pick(v, {
                text: (x) => (typeof x === "string" ? "Base instructions placeholder." : x),
              })
            : v,
        dynamic_tools: (v) => sanitizeDynamicToolList(ctx, v),
      });
      break;
    case "turn_context":
      payload = ctx.pick(p, {
        turn_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        cwd: (v) => (typeof v === "string" ? SANITIZED_CWD : v),
        approval_policy: (v) => v,
        sandbox_policy: (v) => sanitizeSandboxPolicy(ctx, v),
        model: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        personality: (v) => v,
        effort: (v) => v,
        summary: (v) => v,
        collaboration_mode: (v) => sanitizeCollaborationMode(ctx, v),
        developer_instructions: (v) =>
          typeof v === "string"
            ? ctx.sanitizeInstructionText(v, "Developer instructions placeholder.")
            : v,
        user_instructions: (v) => (typeof v === "string" ? "Host context placeholder." : v),
        truncation_policy: (v) => ctx.sanitizeFreeformValue(v),
        model_context_window: (v) => v,
      });
      break;
    case "token_usage_record":
      payload = ctx.pick(p, {
        thread_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        turn_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        session_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        response_id: (v) => (typeof v === "string" ? ctx.mapId(v, "resp") : v),
        model: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        model_provider: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        usage: (v) => sanitizeRolloutUsage(ctx, v),
      });
      break;
    case "response_item":
      payload = sanitizeResponseItemPayload(ctx, p);
      break;
    case "event_msg":
      payload = sanitizeEventMsgPayload(ctx, p);
      break;
    case "compacted":
      payload = ctx.pick(p, {
        message: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        summary: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        text: (v) => (typeof v === "string" ? ctx.sanitizeString(v) : v),
        turn_id: (v) => (typeof v === "string" ? ctx.mapId(v) : v),
        tokens_before: (v) => v,
        tokens_after: (v) => v,
        replacement_history: (v) => {
          const arr = asArray(v);
          return arr
            ? arr
                .map((item) => (isObj(item) ? sanitizeResponseItemPayload(ctx, item) : null))
                .filter((x): x is JsonObj => x !== null)
            : undefined;
        },
      });
      break;
    default:
      return null;
  }
  if (!payload) return null;
  return ctx.pick(raw, {
    timestamp: (v) => (typeof v === "string" ? ctx.shiftIso(v) : v),
    ordinal: (v) => v,
    type: (v) => v,
    payload: () => payload,
  });
}

function sanitizeSessionMetaSource(ctx: SanitizerContext, raw: unknown): unknown {
  if (typeof raw === "string") return ctx.sanitizeString(raw);
  if (!isObj(raw)) return raw;
  const out: JsonObj = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isBlockedKey(k)) continue;
    if (k === "subagent" && isObj(v)) {
      const sub: JsonObj = {};
      for (const [sk, sv] of Object.entries(v)) {
        if (isBlockedKey(sk)) continue;
        if (sk === "thread_spawn" && isObj(sv)) {
          sub[sk] = ctx.pick(sv, {
            parent_thread_id: (x) => (typeof x === "string" ? ctx.mapId(x) : x),
            depth: (x) => x,
            agent_nickname: () => undefined,
            agent_role: (x) => x,
          });
        } else {
          sub[sk] = sanitizeSessionMetaSource(ctx, sv);
        }
      }
      out[k] = sub;
    } else if (ID_KEYS.has(k) && typeof v === "string") {
      out[k] = ctx.mapId(v);
    } else {
      out[k] = ctx.sanitizeFreeformValue(v, k);
    }
  }
  return out;
}

export function sanitizePairedCodexCapture({
  rpcEntries,
  rolloutLines,
  header,
  anchorMs,
  cwd,
  hostHints,
}: SanitizePairedInput): SanitizePairedResult {
  const allowedPrompts: string[] = [];
  const allowedDeveloperInstructions: string[] = [];
  for (const entry of rpcEntries) {
    if ("step" in entry && entry.step.op === "send") {
      allowedPrompts.push(entry.step.text);
    } else if ("sent" in entry && isObj(entry.sent) && isObj(entry.sent.params)) {
      const params = entry.sent.params;
      if (typeof params.developerInstructions === "string") {
        allowedDeveloperInstructions.push(params.developerInstructions);
      }
      const input = asArray(params.input);
      if (input) {
        for (const item of input) {
          if (isObj(item) && typeof item.text === "string") allowedPrompts.push(item.text);
        }
      }
    }
  }
  const ctx = new SanitizerContext(
    anchorMs,
    cwd,
    hostHints,
    allowedPrompts,
    allowedDeveloperInstructions,
  );

  const sanitizedHeader: Header = {
    backend: header.backend,
    fixture: header.fixture,
    description: ctx.sanitizeString(header.description),
    model: header.model,
    ...(header.cli !== undefined && { cli: ctx.sanitizeString(header.cli) }),
    ...(header.source !== undefined && { source: ctx.sanitizeString(header.source) }),
    recordedAt: ctx.shiftIso(header.recordedAt),
  };

  const sanitizedRpc: Entry[] = [];
  for (const entry of rpcEntries) {
    const t = entry.t;
    if ("step" in entry) {
      sanitizedRpc.push({ t, step: sanitizeStep(ctx, entry.step) });
    } else if ("sent" in entry) {
      const sent = sanitizeRpcMessage(ctx, entry.sent, "sent");
      if (sent) sanitizedRpc.push({ t, sent });
    } else if ("frame" in entry) {
      const frame = sanitizeRpcMessage(ctx, entry.frame, "frame");
      if (frame) sanitizedRpc.push({ t, frame });
    } else if ("close" in entry) {
      sanitizedRpc.push({ t, close: true });
    } else if ("error" in entry) {
      sanitizedRpc.push({ t, error: ctx.sanitizeString(entry.error) });
    } else if ("control" in entry) {
      sanitizedRpc.push({
        t,
        control: {
          op: entry.control.op,
          ...(entry.control.taskId !== undefined && {
            taskId: ctx.mapId(entry.control.taskId),
          }),
          ...(entry.control.response !== undefined && {
            response: ctx.sanitizeFreeformValue(entry.control.response),
          }),
          ...(entry.control.error !== undefined && {
            error: ctx.sanitizeString(entry.control.error),
          }),
        },
      });
    }
  }

  const sanitizedRollout: JsonObj[] = [];
  for (const line of rolloutLines) {
    const clean = sanitizeRolloutRow(ctx, line);
    if (clean) sanitizedRollout.push(clean);
  }

  return {
    header: sanitizedHeader,
    rpcEntries: sanitizedRpc,
    rolloutLines: sanitizedRollout,
  };
}
