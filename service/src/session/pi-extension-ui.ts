import { stripVTControlCharacters } from "node:util";
import type {
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
} from "@earendil-works/pi-coding-agent";
import type * as host from "./types";

export interface PiExtensionUiHost {
  identity(): { workspaceId: string; agentId: string; processGeneration: number };
  sendResponse(payload: RpcExtensionUIResponse): void;
  onExtensionUi(event: host.ExtensionUiEvent): void;
  onDialogRequest(request: host.UiDialogRequest): void;
  onDialogResolved(
    request: host.UiDialogRequest & { cancelled: boolean; reason: host.UiDialogResolveReason },
  ): void;
}

// `.slice(0, n)` operates on UTF-16 code units; strip any trailing split lead surrogate.
function cleanText(s: string, n: number): string {
  return stripVTControlCharacters(s.slice(0, n * 8))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .slice(0, n)
    .replace(/[\uD800-\uDBFF]$/, "");
}

function validKey(s: unknown): s is string {
  return typeof s === "string" && s.length > 0 && s.length <= 128;
}

// Owns Pi extension TUI sanitization, transient status/widget events, and interactive
// dialog lifecycles with deterministic timeout cleanup.
export class PiExtensionUi {
  private readonly dialogs = new Map<
    string,
    { request: host.UiDialogRequest; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly host: PiExtensionUiHost,
    private readonly fallbackTimeoutMs = 110_000,
  ) {}

  get size(): number {
    return this.dialogs.size;
  }

  get requests(): host.UiDialogRequest[] {
    return [...this.dialogs.values()].map((d) => d.request);
  }

  handle(f: RpcExtensionUIRequest): void {
    const { method, id } = f;
    const show = (change: host.UiChange) =>
      this.host.onExtensionUi({ ...this.host.identity(), change });

    if (!validKey(id)) return;
    const createdAt = Date.now();
    if (method === "notify" && typeof f.message === "string") {
      show({
        kind: "notify",
        id,
        message: cleanText(f.message, 1024),
        level: f.notifyType ?? "info",
      });
    } else if (method === "setStatus" && validKey(f.statusKey)) {
      const raw = f.statusText;
      if (raw !== undefined && typeof raw !== "string") return;
      show({ kind: "status", key: f.statusKey, text: raw && cleanText(raw, 256) });
    } else if (method === "setWidget" && validKey(f.widgetKey)) {
      const { widgetKey: key, widgetLines: raw, widgetPlacement: placement = "aboveEditor" } = f;
      // PiSubagents already projects structured child cards; suppress duplicate TUI widget lines.
      if (key === "subagent-async") return;
      if (raw !== undefined && !Array.isArray(raw)) return;
      const valid = raw?.filter((l) => typeof l === "string");
      if (valid?.length !== raw?.length && !valid?.length) return;
      const lines = valid?.slice(0, 12).map((l) => cleanText(l, 256));
      show({ kind: "widget", key, placement, lines });
    } else if (
      method === "select" ||
      method === "confirm" ||
      method === "input" ||
      method === "editor"
    ) {
      if (this.dialogs.has(id)) return;
      const timeoutMs = Math.max(
        0,
        ("timeout" in f ? f.timeout : undefined) ?? this.fallbackTimeoutMs,
      );
      const { type: _type, id: requestId, ...dialog } = f;
      const timing = { timeoutMs, createdAt, expiresAt: createdAt + timeoutMs };
      const request = { ...this.host.identity(), ...dialog, requestId, ...timing };
      const timer = setTimeout(() => this.finish(id, "timed_out"), timeoutMs).unref();
      this.dialogs.set(id, { request, timer });
      this.host.onDialogRequest(request);
    }
  }

  respond(
    id: string,
    r: host.UiDialogResponse,
    actor: host.UiDialogResponder = "user",
  ): host.UiDialogResult {
    if (actor !== "user") return "forbidden";
    const pending = this.dialogs.get(id);
    if (!pending) return "not_found";
    if (r.requestId !== id) return "invalid";
    const { request } = pending;
    if (Date.now() >= request.expiresAt) {
      this.finish(id, "timed_out");
      return r.cancelled ? "accepted" : "expired";
    }
    const valid =
      request.method === "confirm" ? typeof r.confirmed === "boolean" : typeof r.value === "string";
    if (!r.cancelled && (!valid || (request.options && !request.options.includes(r.value!))))
      return "invalid";
    this.finish(id, r.cancelled ? "cancelled" : "answered", r);
    return "accepted";
  }

  private finish(
    id: string,
    reason: host.UiDialogResolveReason,
    answer?: host.UiDialogResponse,
  ): void {
    const pending = this.dialogs.get(id);
    if (!pending) return;
    const { request, timer } = pending;
    clearTimeout(timer);
    this.dialogs.delete(id);
    const cancelled = reason !== "answered";
    const value = cancelled
      ? { cancelled: true as const }
      : request.method === "confirm"
        ? { confirmed: answer!.confirmed! }
        : { value: answer!.value! };
    this.host.sendResponse({ type: "extension_ui_response", id, ...value });
    this.host.onDialogResolved({ ...request, cancelled, reason });
  }

  cancelAll(): void {
    for (const id of [...this.dialogs.keys()]) this.finish(id, "stopped");
  }
}
