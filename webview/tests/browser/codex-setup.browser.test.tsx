import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { CodexAuthState, ModelOption } from "../../src/domain/client";
import { initFrame } from "../fakeSocket";
import { cleanupSocketApp, get, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { workspace } from "../helpers/fixtures";
import "../../src/styles.css";

const pi: ModelOption = { id: "openai-codex/gpt-5.4", label: "GPT-5.4 (Pi)", backend: "pi" };
const codex: ModelOption = { id: "gpt-6-astra[1m]", label: "GPT-6 Astra (1M)", backend: "codex" };
const signedOut: CodexAuthState = {
  cliAvailable: true,
  authenticated: false,
  status: "unauthenticated",
  checkedAt: 1,
};
const button = (name: string) => screen.getByRole("button", { name });

afterEach(cleanupSocketApp);

it("opens Codex setup from Add Agent and unlocks the model after recheck", async () => {
  await page.viewport(1100, 800);
  const { sock } = mountSocketApp(
    "ws",
    initFrame([workspace("ws")], {
      codexAuth: signedOut,
      models: [pi],
      config: {
        presets: [{ name: "Coder", avatar: "C", color: "#528bff", model: codex.id }],
      },
    }),
  );
  await page.getByRole("button", { name: "Agents and sessions" }).click();
  await page.getByRole("button", { name: "+ Agent" }).click();
  const name = await screen.findByRole<HTMLInputElement>("textbox", {
    name: "Name (or use preset)",
  });
  fireEvent.change(name, { target: { value: "Draft name" } });
  const trigger = get<HTMLButtonElement>("#add-agent-model");
  const addOverlay = get(".dialog-overlay");

  await page.getByRole("combobox", { name: "Model" }).click();
  const listbox = screen.getByRole("listbox");
  expect(within(listbox).queryByRole("option", { name: /GPT-6 Astra/ })).toBeNull();
  const codexOption = within(listbox).getByRole("option", { name: "Codex (not signed in)" });
  fireEvent.click(codexOption);
  expect(listbox.matches(":popover-open")).toBe(false);

  expect(get(".dialog-codex-setup")).not.toBeNull();
  expect(addOverlay.inert).toBe(true);

  fireEvent.click(button("Re-check"));
  expect(sock.frames("recheck_codex_auth")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Checking…", busy: true })).toBeTruthy();
  const { receive } = socketReceiver(sock);
  receive({ type: "models_update", models: [pi, codex] });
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

it("lets an empty sidebar choose the first chat's agent before creating anything", async () => {
  await page.viewport(1100, 800);
  const preset = { name: "Coder", avatar: "C", color: "#528bff", model: pi.id };
  const { sock } = mountSocketApp(
    undefined,
    initFrame([], {
      models: [pi, { ...codex, effortLevels: ["low", "high"] }],
      config: { presets: [{ ...preset, name: "Writer" }, preset] },
    }),
  );
  await page.getByRole("button", { name: "New chat" }).click();
  expect(sock.frames("create_chat", "create_chat_with_agent")).toEqual([]);
  await expect.element(page.getByRole("button", { name: "Coder" })).toBeVisible();
  await page.getByRole("textbox", { name: "Chat title" }).fill("Notes");
  await page.getByRole("button", { name: "Coder" }).click();
  await page.getByRole("button", { name: "Create chat" }).click();
  expect(sock.frames("create_chat_with_agent")).toMatchObject([{ title: "Notes", name: "Coder" }]);
});
