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
  onDialogResolved(request: host.UiDialogRequest & { cancelled: boolean }): void;
  onUnhandled(frame: unknown): void;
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
    const invalid = () => this.host.onUnhandled({ type: f.type, method, id });
    const show = (change: host.UiChange) =>
      this.host.onExtensionUi({ ...this.host.identity(), change });

    if (!validKey(id)) return invalid();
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
      if (raw !== undefined && typeof raw !== "string") return invalid();
      show({ kind: "status", key: f.statusKey, text: raw && cleanText(raw, 256) });
    } else if (method === "setWidget" && validKey(f.widgetKey)) {
      const { widgetKey: key, widgetLines: raw, widgetPlacement: placement = "aboveEditor" } = f;
      // PiSubagents already projects structured child cards; suppress duplicate TUI widget lines.
      if (key === "subagent-async") return;
      if (raw !== undefined && !Array.isArray(raw)) return invalid();
      const valid = raw?.filter((l) => typeof l === "string");
      if (valid?.length !== raw?.length) {
        invalid();
        if (!valid?.length) return;
      }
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
      const timer = setTimeout(() => this.cancel(id), timeoutMs).unref();
      this.dialogs.set(id, { request, timer });
      this.host.onDialogRequest(request);
    } else {
      invalid();
    }
  }

  respond(id: string, r: host.UiDialogResponse): host.UiDialogResult {
    const pending = this.dialogs.get(id);
    if (!pending) return "not_found";
    if (r.requestId !== id) return "invalid";
    const { request, timer } = pending;
    const cancelled = r.cancelled || Date.now() >= request.expiresAt;
    const valid =
      request.method === "confirm" ? typeof r.confirmed === "boolean" : typeof r.value === "string";
    if (!cancelled && (!valid || (request.options && !request.options.includes(r.value!))))
      return "invalid";
    const answer = request.method === "confirm" ? { confirmed: r.confirmed! } : { value: r.value! };
    const value = cancelled ? { cancelled: true as const } : answer;
    clearTimeout(timer);
    this.dialogs.delete(id);
    this.host.sendResponse({ type: "extension_ui_response", id, ...value });
    this.host.onDialogResolved({ ...request, cancelled: !!cancelled });
    return "accepted";
  }

  cancel(id: string): void {
    this.respond(id, { requestId: id, cancelled: true });
  }

  cancelAll(): void {
    for (const id of [...this.dialogs.keys()]) this.cancel(id);
  }
}
