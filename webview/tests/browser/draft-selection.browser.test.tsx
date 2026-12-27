import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { initFrame } from "../fakeSocket";
import { agent, systemStatusFixture, workspace } from "../helpers/fixtures";
import {
  button,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(cleanupSocketApp);

it("routes slash suggestions and Fast actions to the mentioned agent without sending the draft", async () => {
  await themedViewport(390, 844, "light");
  const model = {
    id: "gpt-6.3-astra[1m]",
    label: "Astra",
    backend: "codex",
    fastTier: "priority",
  } as const;
  const main = workspace("main", {
    agents: [
      agent("a", { name: "Alpha", backend: "pi", effortLevels: ["off"] }),
      agent("b", {
        name: "Beta",
        backend: "codex",
        model: model.id,
        isDefault: false,
        effortLevels: ["low", "high"],
      }),
    ],
  });
  const { sock } = mountSocketApp(
    main.id,
    initFrame([main], {
      globalFast: { source: "duration", until: Date.now() + 60000 },
      models: [model],
      globalCommands: ["fast", "goal", "effort"].map((name) => ({
        name,
        source: "panel",
        argumentHint: "",
        description: "",
      })),
    }),
  );
  const input = page.getByRole("textbox");
  expect(button(/^Fast ·/).query()).toBeNull();
  await input.fill("@Beta /");
  const menu = page.getByRole("listbox", { name: "Commands" });
  expect(menu.element().textContent).toContain("Beta · Codex");
  for (const name of ["/goal", "/effort", "/fast", "/compact"])
    expect(menu.getByText(name, { exact: true }).element()).toBeTruthy();
  expect(menu.element().textContent).not.toMatch(/instructions|reload/);
  await menu.getByText("/compact").click();
  expect(get<HTMLTextAreaElement>(".chat-input").value).toBe("@Beta /compact ");
  await input.fill("/");
  expect(menu.element().textContent).toContain("Alpha · Pi");
  expect(menu.element().textContent).not.toMatch(/goal|effort|fast/);
  expect(menu.element().textContent).toContain("[instructions]");
  expect(menu.element().textContent).toContain("/reload");

  socketReceiver(sock).receive({
    type: "system_status",
    ...systemStatusFixture,
    globalFast: { source: "duration", until: Date.now() + 120000 },
  });
  await input.fill("@Beta /fast");
  await userEvent.keyboard("{Enter}");
  expect(sock.frames("send_message")).toHaveLength(0);
  await button("Cancel").click();
  await input.fill("@Beta unfinished draft");
  await button(/^Fast ·/).click();
  expect(sock.frames("send_message")).toHaveLength(0);
  await button("Turn off for all sessions").click();
  expect(sock.frames("send_message")).toMatchObject([
    { workspaceId: main.id, target: "b", content: "/fast off" },
  ]);
  expect(get<HTMLTextAreaElement>(".chat-input").value).toBe("@Beta unfinished draft");
});
