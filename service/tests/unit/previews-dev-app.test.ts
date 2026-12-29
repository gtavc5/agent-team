import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, onTestFinished } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { PreviewServer } from "../../src/server/preview-server";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => new Promise<void>((done) => server.close(() => done())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function app(name: string) {
  const server = createServer((req, res) => {
    if (req.url === "/headers") {
      res.setHeader("www-authenticate", "Bearer");
      res.setHeader("authentication-info", "nextnonce=server");
      res.setHeader("set-cookie", [
        `sid=${name}; Path=/; Max-Age=2592000`,
        "agent_team_session=bad",
        "__yaat_preview=bad",
      ]);
      res.end(JSON.stringify(req.headers));
    } else {
      res.writeHead(302, { location: decodeURIComponent(req.url!.slice(1)) }).end();
    }
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, req) => {
    socket.on("message", () =>
      socket.send(`${name}:${req.headers.cookie}:${req.headers.authorization}`),
    );
  });
  return listen(server);
}

async function browser() {
  const preview = new PreviewServer({
    host: "127.0.0.1",
    port: 0,
    internalPort: (p) => p === Number(new URL(main).port),
  });
  const main: string = await listen(createServer((req, res) => void preview.open(req, res)));
  onTestFinished(() => preview.close());
  // Browsers share all cookies on this host across ports.
  const jar = new Map([
    ["agent_team_session", "owner"],
    ["unrelated", "private"],
  ]);
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  async function request(url: string, headers: Record<string, string> = {}) {
    const res = await fetch(url, { headers: { cookie: cookie(), ...headers }, redirect: "manual" });
    for (const item of res.headers.getSetCookie()) {
      const [key, value] = item.split(";", 1)[0].split("=");
      jar.set(key, value);
    }
    return res;
  }
  const grant = (url: string) =>
    fetch(main, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url }),
    });
  async function open(url: string) {
    const data = (await (await grant(url)).json()) as { url: string; shared: boolean };
    const response = await request(data.url);
    expect(response.status).toBe(302);
    expect(data.shared).toBe(false);
    return new URL(data.url).origin;
  }
  async function hmr(origin: string) {
    const socket = new WebSocket(origin.replace(/^http/, "ws"), {
      origin,
      headers: { cookie: cookie(), authorization: "Bearer hmr" },
    });
    onTestFinished(() => socket.terminate());
    await once(socket, "open");
    return socket;
  }
  return { main, grant, open, request, hmr };
}

it("keeps two apps' cookies and HMR connections independent even when the browser shares cookies", async () => {
  const first = await app("a");
  const second = await app("b");
  const { main, grant, open, request, hmr } = await browser();
  const a = await open(first);
  const headers = {
    authorization: "Bearer test",
    "x-api-key": "dev",
    "x-auth-token": "token",
    "x-access-token": "access",
    "x-authorization": "auth",
  };
  const res = await request(`${a}/headers`, headers);
  expect(res.headers.get("www-authenticate")).toBe("Bearer");
  expect(res.headers.get("authentication-info")).toBe("nextnonce=server");
  expect(res.headers.getSetCookie()).toHaveLength(1);
  expect(res.headers.getSetCookie()[0]).toContain("Max-Age=43200;");
  const received: unknown = await res.json();
  expect(received).toMatchObject(headers);
  expect(received).not.toHaveProperty("cookie");
  const wsA = await hmr(a);
  const b = await open(second);
  expect(b).not.toBe(a);
  expect(await (await request(`${b}/headers`)).json()).not.toHaveProperty("cookie");
  const wsB = await hmr(b);
  expect(await open(`${first}/another`)).toBe(a);
  for (const [socket, origin, name] of [
    [wsA, a, "a"],
    [wsB, b, "b"],
  ] as const) {
    expect(await (await request(`${origin}/headers`)).json()).toMatchObject({
      cookie: `sid=${name}`,
    });
    const message = once(socket, "message");
    socket.send("ping");
    expect(String((await message)[0])).toBe(`${name}:sid=${name}:Bearer hmr`);
  }
  for (const url of [a, b, main, "https://203.0.113.1", "http://169.254.169.254"])
    expect((await grant(url)).status).toBe(403);
});

it("keeps redirects local unless an app explicitly redirects to another HTTP(S) origin", async () => {
  const target = await app("dev");
  const { open, request } = await browser();
  const origin = await open(target);
  const redirect = async (to: string) =>
    (await request(`${origin}/${encodeURIComponent(to)}`)).headers.get("location");
  expect(await redirect(`${target}/login?next=/home#step`)).toBe("/login?next=/home#step");
  expect(await redirect("https://sso.example/start")).toBe("https://sso.example/start");
  for (const to of [
    "javascript:alert(1)",
    "data:,text",
    "//elsewhere/path",
    "/\\elsewhere",
    `${target}//elsewhere`,
  ])
    expect(await redirect(to)).toBeNull();
});
