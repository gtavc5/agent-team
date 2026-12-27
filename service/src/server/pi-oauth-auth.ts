import { addAbortListener } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import { z } from "zod";
import { codexAccountId, type OAuthQuotaContext } from "../quota/oauth";
import { writeAtomicText } from "../storage/atomic-write";
import { hostPaths } from "../storage/host-paths";

const credential = z.looseObject({
  type: z.literal("oauth"),
  access: z.string().min(1),
  refresh: z.string().min(1),
  expires: z.number(),
});
const rotation = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});

function readAuth(file: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<
      string,
      unknown
    >;
  } catch {
    throw new Error("Cannot read Pi credentials");
  }
}

async function acquire(target: string, signal: AbortSignal, onCompromised: () => void) {
  const deadline = Date.now() + 30_000;
  let permissionRetries = 0;
  for (;;) {
    signal.throwIfAborted();
    try {
      return await lock(target, { retries: 0, stale: 30_000, realpath: false, onCompromised });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const transient = process.platform === "win32" && code === "EPERM" && permissionRetries++ < 5;
      if (code !== "ELOCKED" && !transient) throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      await delay(Math.min(100, remaining), undefined, { signal });
    }
  }
}

async function rotate(id: string, entry: z.infer<typeof credential>) {
  const kimi = id === "kimi-coding";
  const host =
    process.env.KIMI_CODE_OAUTH_HOST || process.env.KIMI_OAUTH_HOST || "https://auth.kimi.com";
  const url = kimi
    ? `${host.replace(/\/+$/, "")}/api/oauth/token`
    : "https://auth.openai.com/oauth/token";
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: entry.refresh,
    client_id: kimi ? "17e5f671-d194-4dfb-9706-5516cb48c098" : "app_EMoamEEZ73f0CkXaXp7hrann",
  });
  for (let attempt = 0; ; attempt++) {
    if (attempt) await delay(attempt * 1000);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      redirect: "error",
      body,
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    if (!response?.ok) {
      await response?.body?.cancel();
      if (kimi && attempt < 2 && (!response || response.status === 429 || response.status >= 500))
        continue;
      throw new Error("Pi OAuth refresh failed");
    }
    try {
      const { access_token, refresh_token, expires_in } = rotation.parse(await response.json());
      const expires = Date.now() + expires_in * 1000;
      if (!Number.isFinite(expires)) throw new Error();
      return {
        ...entry,
        access: access_token,
        refresh: refresh_token,
        expires,
        ...(!kimi && { accountId: codexAccountId(access_token) }),
      };
    } catch {
      throw new Error("Invalid Pi OAuth refresh response");
    }
  }
}

async function refresh(target: string, id: string, signal: AbortSignal) {
  let compromised = false;
  const release = await acquire(target, signal, () => {
    compromised = true;
  });
  try {
    signal.throwIfAborted();
    const data = readAuth(target);
    const entry = credential.safeParse(data[id]).data;
    if (!entry) return;
    if (Date.now() < entry.expires) return entry.access;

    // Once rotation starts the old refresh token may be spent, even if the reader cancels.
    const updated = await rotate(id, entry);
    if (compromised) throw new Error("Pi credential lock compromised");
    data[id] = updated;
    // Write atomically with 0600 mode without touching host ~/.pi/agent directory permissions.
    writeAtomicText(target, JSON.stringify(data, null, 2), () => {
      if (compromised) throw new Error("Pi credential lock compromised");
    });
    return updated.access;
  } finally {
    await release();
  }
}

type PendingRefresh = {
  result: Promise<string | undefined>;
  waiting: AbortController;
  readers: number;
};

export class PiOAuthCredentialStore {
  private readonly pending = new Map<string, PendingRefresh>();

  constructor(private readonly options: { piHomeDir?: string; hostPiAgentDir?: string } = {}) {}

  get inFlight(): boolean {
    return this.pending.size > 0;
  }

  private authPath(): string {
    const { piHomeDir, hostPiAgentDir } = this.options;
    if (piHomeDir !== undefined) {
      const file = path.join(piHomeDir, "auth.json");
      if (fs.lstatSync(file, { throwIfNoEntry: false })) return file;
    }
    return path.join(hostPiAgentDir ?? hostPaths().piAgent, "auth.json");
  }

  private current(id: string) {
    if (id !== "openai-codex" && id !== "kimi-coding") return;
    try {
      const file = this.authPath();
      const entry = credential.safeParse(readAuth(file)[id]).data;
      if (entry) return { file, entry };
    } catch {
      // Missing or unreadable credentials do not configure a provider.
    }
  }

  hasOAuth(id: string): boolean {
    return !!this.current(id);
  }

  context(): OAuthQuotaContext {
    return {
      hasOAuth: (id) => this.hasOAuth(id),
      token: (id, signal) => this.getAccessToken(id, signal),
    };
  }

  async getAccessToken(id: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    const current = this.current(id);
    if (!current) return;
    if (Date.now() < current.entry.expires) return current.entry.access;

    // Pi locks the real target, not the controlled home's symlink (#11655).
    const target = fs.realpathSync.native(current.file);
    const key = `${target}\0${id}`;
    let pending = this.pending.get(key);
    if (!pending) {
      const waiting = new AbortController();
      const result = refresh(target, id, waiting.signal).finally(() => this.pending.delete(key));
      pending = { result, waiting, readers: 0 };
      this.pending.set(key, pending);
    }
    pending.readers++;
    using _listener =
      signal &&
      addAbortListener(signal, () => {
        if (--pending.readers === 0) pending.waiting.abort();
      });
    const access = await pending.result;
    signal?.throwIfAborted();
    return access;
  }
}
