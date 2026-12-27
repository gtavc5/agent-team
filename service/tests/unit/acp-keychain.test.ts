import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: execFileSyncMock };
});

import {
  decodeAgyKeychainToken,
  localCredentialId,
  readKeychainAgyToken,
} from "../../src/acp-provider/auth";
import { testDirectory } from "./helpers/temp-directory";

const payload = {
  id_token_email: "keychain@example.test",
  token: { refresh_token: "refresh-keychain", access_token: "access" },
};

beforeEach(() => {
  execFileSyncMock.mockReset();
});

describe("agy keychain credentials", () => {
  it("decodes go-keyring base64 payloads and plain JSON", () => {
    const base64 = `go-keyring-base64:${Buffer.from(JSON.stringify(payload)).toString("base64")}`;
    expect(decodeAgyKeychainToken(`${base64}\n`)).toEqual(payload);
    expect(decodeAgyKeychainToken(JSON.stringify(payload))).toEqual(payload);
    expect(decodeAgyKeychainToken("not json")).toBeUndefined();
    expect(decodeAgyKeychainToken("")).toBeUndefined();
  });

  it("reads the agy keyring entry only for the real user home", () => {
    const base64 = `go-keyring-base64:${Buffer.from(JSON.stringify(payload)).toString("base64")}`;
    execFileSyncMock.mockReturnValue(`${base64}\n`);

    expect(readKeychainAgyToken(process.env, "darwin")).toEqual(payload);
    expect(execFileSyncMock).toHaveBeenCalledWith(
      "/usr/bin/security",
      ["find-generic-password", "-s", "gemini", "-a", "antigravity-unified", "-w"],
      expect.objectContaining({ encoding: "utf8" }),
    );

    // Redirected HOME (tests, alternate profiles) must not read the OS keyring.
    execFileSyncMock.mockClear();
    const redirected = { ...process.env, HOME: path.join(testDirectory("agy-home-"), "home") };
    expect(readKeychainAgyToken(redirected, "darwin")).toBeUndefined();
    expect(localCredentialId(redirected)).toBeUndefined();
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it("treats a missing or locked keyring entry as logged out", () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error("security: item not found");
    });
    expect(readKeychainAgyToken(process.env, "darwin")).toBeUndefined();
  });
});
