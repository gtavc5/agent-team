import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { CodexAuthState, ModelOption } from "../../src/domain/client";
import { CODEX_LOGIN_COMMAND } from "../../src/workspace/dialogs";
import { initFrame } from "../fakeSocket";
import { cleanupSocketApp, get, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { agent, workspace } from "../helpers/fixtures";
import "../../src/styles.css";

const pi: ModelOption = { id: "openai-codex/gpt-5.4", label: "GPT-5.4 (Pi)", backend: "pi" };
const heliumAcp: ModelOption = {
  id: "antigravity-acp/gemini-helium",
  label: "Gemini Helium",
  backend: "pi",
  effortLevels: ["low", "medium", "high", "xhigh"],
};
const heliumUltra: ModelOption = {
  id: "google-ai-ultra/gemini-helium",
  label: "Gemini Helium",
  backend: "pi",
  effortLevels: ["low", "medium", "high", "xhigh"],
};
const codex: ModelOption = { id: "gpt-6-astra[1m]", label: "GPT-6 Astra (1M)", backend: "codex" };
const signedOut: CodexAuthState = {
  cliAvailable: true,
  authenticated: false,
  status: "unauthenticated",
  checkedAt: 1,
};
const button = (name: string) => screen.getByRole("button", { name });

afterEach(cleanupSocketApp);

it("stacks Codex setup over Add Agent via ModelSelect, keeps Escape scoped to the popover, and unlocks live", async () => {
  await page.viewport(1100, 800);
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const { sock } = mountSocketApp(
    "ws",
    initFrame([workspace("ws")], {
      codexAuth: signedOut,
      models: [heliumAcp, heliumUltra, pi],
      config: {
        presets: [{ name: "Coder", avatar: "C", color: "#528bff", model: codex.id }],
      },
    }),
  );
  await page.getByRole("button", { name: "Agents and sessions" }).click();
  await page.getByRole("button", { name: "+ Agent" }).click();
  const name = screen.getByRole<HTMLInputElement>("textbox", { name: "Name (or use preset)" });
  fireEvent.change(name, { target: { value: "Draft name" } });
  const trigger = get<HTMLButtonElement>("#add-agent-model");
  const addOverlay = get(".dialog-overlay");

  // Open the top-layer ModelSelect popover and verify Helium deduplication + Escape isolation.
  await page.getByRole("combobox", { name: "Model" }).click();
  const listbox = screen.getByRole("listbox");
  expect(listbox.matches(":popover-open")).toBe(true);
  expect(within(listbox).getAllByRole("option", { name: "Helium" })).toHaveLength(1);
  expect(within(listbox).queryByRole("option", { name: /GPT-6 Astra/ })).toBeNull();
  expect(within(listbox).getByRole("option", { name: "GPT-5.4 (Pi)" })).toBeTruthy();

  // Escape closes ONLY the ModelSelect popover, restoring focus to the trigger and keeping Add Agent open.
  await userEvent.keyboard("{Escape}");
  expect(listbox.matches(":popover-open")).toBe(false);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Re-open and choose "Codex (not signed in)" inside the Codex harness band to launch setup.
  await page.getByRole("combobox", { name: "Model" }).click();
  const codexOption = within(listbox).getByRole("option", { name: "Codex (not signed in)" });
  fireEvent.click(codexOption);
  expect(listbox.matches(":popover-open")).toBe(false);

  const setupOverlay = get(".dialog-codex-setup-overlay");
  const setup = get(".dialog-codex-setup", setupOverlay);
  expect(addOverlay.inert).toBe(true);
  const code = get(".codex-cmd-code", setup);
  const copy = get(".codex-copy-btn", setup);
  expect(code.textContent).toBe(CODEX_LOGIN_COMMAND);

  fireEvent.click(copy);
  await expect.poll(() => copy.textContent).toBe("Copied");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(CODEX_LOGIN_COMMAND);

  fireEvent.click(button("Re-check"));
  expect(sock.frames("recheck_codex_auth")).toHaveLength(1);
  const { receive } = socketReceiver(sock);
  receive({ type: "models_update", models: [heliumAcp, heliumUltra, pi, codex] });
  receive({
    type: "codex_auth_update",
    codexAuth: { ...signedOut, authenticated: true, status: "authenticated", checkedAt: 2 },
  });
  await expect.poll(() => document.querySelector(".dialog-codex-setup")).toBeNull();
  expect(addOverlay.inert).toBe(false);
  expect(name.value).toBe("Draft name");
  expect(document.activeElement).toBe(name);

  // Re-open ModelSelect and verify the unlocked Codex model is selectable.
  await page.getByRole("combobox", { name: "Model" }).click();
  const unlocked = within(listbox).getByRole("option", { name: /GPT-6 Astra/ });
  fireEvent.click(unlocked);
  expect(trigger.textContent).toContain("GPT-6 Astra");
});

it("switches models in AgentsPanel via the inline ModelSelect popover without single-harness bands", async () => {
  await page.viewport(1100, 800);
  const { sock } = mountSocketApp(
    "ws",
    initFrame(
      [
        workspace("ws", {
          agents: [
            agent("a1", {
              name: "Allen",
              model: heliumAcp.id,
              effortLevels: ["low", "medium", "high", "xhigh"],
            }),
          ],
        }),
      ],
      {
        codexAuth: { ...signedOut, authenticated: true, status: "authenticated" },
        models: [heliumAcp, heliumUltra, pi, codex],
      },
    ),
  );
  await page.getByRole("button", { name: "Agents and sessions" }).click();
  const trigger = page.getByRole("combobox", { name: "Allen's model" });
  await expect.element(trigger).toHaveTextContent("Gemini Helium");
  await trigger.click();

  const listbox = screen.getByRole("listbox", { name: "Allen's model" });
  expect(listbox.matches(":popover-open")).toBe(true);
  // Single-backend inline switcher omits the Pi harness header band and deduplicates Helium.
  expect(within(listbox).queryByRole("group", { name: "𝝿" })).toBeNull();
  expect(within(listbox).getAllByRole("option", { name: "Helium" })).toHaveLength(1);

  fireEvent.click(within(listbox).getByRole("option", { name: "GPT-5.4 (Pi)" }));
  expect(listbox.matches(":popover-open")).toBe(false);
  expect(sock.frames("send_message")).toMatchObject([
    { workspaceId: "ws", target: "a1", content: `/model ${pi.id}` },
  ]);
});
