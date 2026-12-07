import { fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { CodexAuthState, ModelOption } from "../../src/domain/client";
import { CODEX_LOGIN_COMMAND } from "../../src/workspace/dialogs";
import { CODEX_SETUP_VALUE } from "../../src/workspace/models";
import { initFrame } from "../fakeSocket";
import {
  box,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { workspace } from "../helpers/fixtures";
import "../../src/styles.css";

const pi: ModelOption = { id: "openai-codex/gpt-5.4", label: "GPT-5.4 (Pi)", backend: "pi" };
const codex: ModelOption = { id: "gpt-6-astra", label: "GPT-6 Astra", backend: "codex" };
const signedOut: CodexAuthState = {
  cliAvailable: true,
  authenticated: false,
  status: "unauthenticated",
  checkedAt: 1,
};
const button = (name: string) => screen.getByRole("button", { name });
const option = (value: string) => `option[value="${value}"]`;

afterEach(cleanupSocketApp);

it.each([1100, 390])(
  "stacks Codex setup over Add Agent and restores its draft and focus at %ipx",
  async (width) => {
    await page.viewport(width, 800);
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const { sock } = mountSocketApp(
      "ws",
      initFrame([workspace("ws")], {
        codexAuth: signedOut,
        config: {
          models: [pi],
          presets: [{ name: "Coder", avatar: "C", color: "#528bff", model: codex.id }],
        },
      }),
    );
    fireEvent.click(get(".agents-chip"));
    fireEvent.click(button("+ Agent"));
    const name = screen.getByRole<HTMLInputElement>("textbox", { name: "Name (or use preset)" });
    fireEvent.change(name, { target: { value: "Draft name" } });
    const select = get<HTMLSelectElement>("#add-agent-model");
    const addOverlay = get(".dialog-overlay");
    const hint = get(".codex-auth-hint");
    expect(getComputedStyle(get(option(CODEX_SETUP_VALUE), select)).fontStyle).toBe("italic");
    expect(getComputedStyle(hint).fontStyle).toBe("italic");
    expect(select.querySelector(option(codex.id))).toBeNull();
    expect(select.querySelector(option(pi.id))).not.toBeNull();

    fireEvent.click(hint);
    const setupOverlay = get(".dialog-codex-setup-overlay");
    const setup = get(".dialog-codex-setup", setupOverlay);
    expect(Number(getComputedStyle(setupOverlay).zIndex)).toBeGreaterThan(
      Number(getComputedStyle(addOverlay).zIndex),
    );
    expect(addOverlay.inert).toBe(true);
    const code = get(".codex-cmd-code", setup);
    const copy = get(".codex-copy-btn", setup);
    expect(code.textContent).toBe(CODEX_LOGIN_COMMAND);
    expect(box(setup).left).toBeGreaterThanOrEqual(0);
    expect(box(setup).right).toBeLessThanOrEqual(width);
    expect(box(copy).left).toBeGreaterThanOrEqual(box(code).right - 1);
    expect(box(copy).right).toBeLessThanOrEqual(box(setup).right);

    fireEvent.click(copy);
    await expect.poll(() => copy.textContent).toBe("Copied");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(CODEX_LOGIN_COMMAND);

    fireEvent.click(button("Re-check"));
    expect(sock.frames("recheck_codex_auth")).toHaveLength(1);
    const { receive } = socketReceiver(sock);
    receive({ type: "models_update", models: [pi, codex] });
    receive({
      type: "codex_auth_update",
      codexAuth: { ...signedOut, authenticated: true, status: "authenticated", checkedAt: 2 },
    });
    await expect.poll(() => document.querySelector(".dialog-codex-setup")).toBeNull();
    expect(addOverlay.inert).toBe(false);
    expect(select.querySelector(option(codex.id))).not.toBeNull();
    expect(name.value).toBe("Draft name");
    expect(document.activeElement).toBe(name);
  },
);
