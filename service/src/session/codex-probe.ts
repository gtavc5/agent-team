import * as os from "node:os";
import { codexBinary } from "../config/codex-binary";
import {
  AppServerClient,
  spawnAppServer,
  type GetAccountResponse,
  type RateLimitSnapshot,
  type Transport,
} from "./codex-rpc";

export type CodexAuthStatus = "authenticated" | "unauthenticated" | "unavailable" | "error";

export interface CodexAuthState {
  cliAvailable: boolean;
  authenticated: boolean;
  status: CodexAuthStatus;
  accountType?: string | null;
  error?: string;
  checkedAt: number;
}

export function codexProcessEnv(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  if (env.OPENAI_API_KEY && !env.CODEX_API_KEY) env.CODEX_API_KEY = env.OPENAI_API_KEY;
  return env;
}

// Account probes share a short-lived app-server and never open a thread.
async function probeAccount<Response, Result>(
  createTransport: () => Transport,
  timeoutMs: number,
  request: {
    method: string;
    params: unknown;
    project: (response: Response) => Result;
    onError: (error: unknown) => Result;
  },
  signal?: AbortSignal,
): Promise<Result> {
  let transport: Transport | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Codex account probe timed out"));
    timer = setTimeout(cancel, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", cancel, { once: true });
  });
  const attempt = async () => {
    transport = createTransport();
    const client = new AppServerClient(transport, {
      notification: () => {},
      request: () => Promise.reject(new Error("not answered")),
      close: () => {},
    });
    await client.initialize();
    signal?.throwIfAborted();
    const response = await client.request<Response>(request.method, request.params);
    return request.project(response);
  };
  try {
    return await Promise.race([attempt(), interrupted]);
  } catch (error) {
    return request.onError(error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    transport?.close();
  }
}

export async function probeCodexRateLimits(
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<RateLimitSnapshot | null> {
  if (signal?.aborted) return null;
  return probeAccount<{ rateLimits: RateLimitSnapshot }, RateLimitSnapshot | null>(
    () => spawnAppServer({ cwd: os.tmpdir(), env }),
    15_000,
    {
      method: "account/rateLimits/read",
      params: { excludeResetCreditDetails: true },
      project: (res) => res.rateLimits,
      onError: () => null,
    },
    signal,
  );
}

export async function probeCodexAccount(
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    timeoutMs?: number;
    transport?: () => Transport;
    codexBinary?: () => string;
  },
): Promise<CodexAuthState> {
  const failure = (status: "unavailable" | "error", error: unknown): CodexAuthState => ({
    cliAvailable: status !== "unavailable",
    authenticated: false,
    status,
    accountType: null,
    error: error instanceof Error ? error.message : String(error),
    checkedAt: Date.now(),
  });
  if (opts?.codexBinary || !opts?.transport) {
    try {
      (opts?.codexBinary ?? codexBinary)();
    } catch (error) {
      return failure("unavailable", error);
    }
  }

  return probeAccount<GetAccountResponse, CodexAuthState>(
    () => (opts?.transport ? opts.transport() : spawnAppServer({ cwd: os.tmpdir(), env })),
    opts?.timeoutMs ?? 5_000,
    {
      method: "account/read",
      params: { refreshToken: false },
      project: (res) => {
        const authenticated = res?.account != null || res?.requiresOpenaiAuth === false;
        return {
          cliAvailable: true,
          authenticated,
          status: authenticated ? "authenticated" : "unauthenticated",
          accountType: res?.account?.type ?? null,
          checkedAt: Date.now(),
        };
      },
      onError: (error) => failure("error", error),
    },
  );
}
