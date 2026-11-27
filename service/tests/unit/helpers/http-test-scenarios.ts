import type { AddressInfo, Server } from "node:net";
import type { RequestOptions } from "./loopback-request";

export async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

export function closeLoopback(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

export const loginForm = {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: "username=u&password=p",
} satisfies RequestOptions;

export function sessionCookie(headers: { "set-cookie"?: string[] }): string {
  return String(headers["set-cookie"]?.[0]).split(";")[0];
}
