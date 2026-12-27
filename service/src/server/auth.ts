import * as crypto from "crypto";
import type * as http from "http";
import * as net from "node:net";
import type { AuthConfig } from "../config/config";
import { isChineseLanguage } from "../config/i18n";
import { readBody } from "./http/response";

export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  const v4 = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
  if (net.isIPv4(v4)) return v4.startsWith("127.");
  if (!net.isIPv6(normalized)) return false;
  try {
    return new URL(`http://[${normalized}]/`).hostname === "[::1]";
  } catch {
    return false;
  }
}

function isHttpsRequest(req: http.IncomingMessage): boolean {
  if ("encrypted" in req.socket && req.socket.encrypted) return true;
  const forwarded = req.headers["x-forwarded-proto"];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return first?.split(",", 1)[0]?.trim().toLowerCase() === "https";
}

// Cookie sessions for the one configured user. The config is read on every
// call: config.toml hot-reloads.
export class Auth {
  constructor(
    private config: () => AuthConfig | null,
    private userLanguage?: () => string | undefined,
  ) {}

  get enabled(): boolean {
    return !!this.config();
  }

  isAuthenticated(req: http.IncomingMessage): boolean {
    if (!this.config()) return true;
    const token = parseCookies(req.headers.cookie)["agent_team_session"];
    return !!token && this.validateSessionCookie(token);
  }

  handleLogin(req: http.IncomingMessage, res: http.ServerResponse): void {
    const zh = isChineseLanguage(this.userLanguage?.());
    const page = zh ? LOGIN_PAGE_ZH : LOGIN_PAGE_EN;
    if (req.method === "GET") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(page);
      return;
    }

    if (req.method === "POST") {
      return void this.handleLoginPost(req, res, page, zh);
    }

    res.statusCode = 405;
    res.end();
  }

  private async handleLoginPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    page: string,
    zh: boolean,
  ): Promise<void> {
    const body = await readBody(req, res, 8192, "destroy");
    if (body === undefined) return;
    const params = new URLSearchParams(body.toString());
    const auth = this.config();
    if (!auth) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const usernameMatches = credentialMatches(params.get("username"), auth.username);
    const passwordMatches = credentialMatches(params.get("password"), auth.password);
    if (usernameMatches && passwordMatches) {
      const cookie = this.makeSessionCookie(auth);
      const maxAge = auth.max_age_days * 86400;
      const secure = isHttpsRequest(req) ? "; Secure" : "";
      res.setHeader(
        "Set-Cookie",
        `agent_team_session=${cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`,
      );
      res.statusCode = 302;
      // Relative: the app may live under a reverse-proxy prefix, and a
      // home-screen app that navigates outside its manifest scope gets
      // Safari's toolbar back.
      const ws = new URL(req.url ?? "/login", "http://localhost").searchParams.get("ws");
      res.setHeader("Location", ws ? `./?ws=${encodeURIComponent(ws)}` : "./");
      res.end();
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        page.replace(
          "<!--ERROR-->",
          `<p style="color:#ff6b6b;margin:0 0 16px">${zh ? "用户名或密码错误" : "Incorrect username or password"}</p>`,
        ),
      );
    }
  }

  private signToken(auth: AuthConfig, payload: string): string {
    // Derive the signing key from both session_secret and password so changing
    // auth.password alone immediately revokes existing session cookies.
    const key = crypto.createHmac("sha256", auth.session_secret).update(auth.password).digest();
    return crypto.createHmac("sha256", key).update(payload).digest("hex");
  }

  private makeSessionCookie(auth: AuthConfig): string {
    const expires = Date.now() + auth.max_age_days * 86400_000;
    const payload = `${auth.username}:${expires}`;
    return `${payload}:${this.signToken(auth, payload)}`;
  }

  private validateSessionCookie(cookie: string): boolean {
    const auth = this.config();
    if (!auth) return true;
    const parts = cookie.split(":");
    if (parts.length !== 3) return false;
    const [user, expiresStr, sig] = parts;
    if (!/^\d+$/.test(expiresStr)) return false;
    const expires = Number(expiresStr);
    if (!Number.isSafeInteger(expires) || Date.now() > expires) return false;
    if (!credentialMatches(user, auth.username)) return false;
    const expected = this.signToken(auth, `${user}:${expiresStr}`);
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expected);
    if (sigBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expectedBuf);
  }
}

function credentialMatches(actual: string | null, expected: unknown): boolean {
  if (actual === null || typeof expected !== "string") return false;
  const actualDigest = crypto.createHash("sha256").update(actual, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(actualDigest, expectedDigest);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    result[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return result;
}

const LOGIN_PAGE_EN = buildLoginPage({
  lang: "en",
  title: "Login — Agent Team",
  username: "Username",
  password: "Password",
  submit: "Login",
});

const LOGIN_PAGE_ZH = buildLoginPage({
  lang: "zh-CN",
  title: "登录 — Agent Team",
  username: "用户名",
  password: "密码",
  submit: "登录",
});

function buildLoginPage(strings: {
  lang: string;
  title: string;
  username: string;
  password: string;
  submit: string;
}): string {
  return `<!DOCTYPE html>
<html lang="${strings.lang}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="manifest" href="manifest.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Agents">
<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">
<title>${strings.title}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0d1117;color:#c9d1d9;font-family:-apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}
form{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:32px;width:320px}
h2{text-align:center;margin-bottom:24px;font-size:20px;color:#e6edf3}
label{display:block;font-size:13px;margin-bottom:6px;color:#8b949e}
input{width:100%;padding:10px 12px;border:1px solid #30363d;border-radius:6px;background:#0d1117;color:#c9d1d9;font-size:15px;margin-bottom:16px;outline:none}
input:focus{border-color:#58a6ff}
button{width:100%;padding:10px;border:none;border-radius:6px;background:#238636;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
button:active{background:#2ea043}
</style>
</head><body>
<form method="POST">
<h2>Agent Team</h2>
<!--ERROR-->
<label>${strings.username}</label><input name="username" autocomplete="username" required>
<label>${strings.password}</label><input name="password" type="password" autocomplete="current-password" required>
<button type="submit">${strings.submit}</button>
</form>
</body></html>`;
}
