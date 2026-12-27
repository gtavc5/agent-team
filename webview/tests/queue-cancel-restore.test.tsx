import { fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { initFrame, messagePage } from "./fakeSocket";
import { flushEffects } from "./helpers/appTestKit";
import { agent, message, workspace } from "./helpers/fixtures";
import { resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { advanceTime, mountStateApp, receive } from "./helpers/stateTestKit";

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

it("keeps the picked quote when switching sessions", async () => {
  const alpha = agent("a1", { name: "Alpha", avatar: "A" });
  const source = workspace("w1", { name: "Source", agents: [alpha] });
  const other = workspace("w2", { name: "Other", agents: [agent("b1", { name: "Beta" })] });
  const original = message("original", { agentId: alpha.id, content: "The original answer" });
  localStorage.setItem("activeWsId", source.id);
  const { sock } = mountStateApp(initFrame([source, other]));
  receive(sock, messagePage(source.id, [original]));
  advanceTime(20);

  fireEvent.click(document.querySelector("#msg-original .btn-quote")!);
  fireEvent.click(
    within(document.querySelector(".sidebar")!).getByText(other.name, { exact: true }),
  );
  expect(document.querySelector(".quote-bar-preview")?.textContent).toBe(original.content);

  const input = document.querySelector("textarea.chat-input")!;
  fireEvent.change(input, { target: { value: "Destination draft" } });
  await flushEffects(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(sock.frames("send_message").at(-1)).toMatchObject({
    workspaceId: other.id,
    quote: {
      messageId: original.id,
      agentId: alpha.id,
      content: original.content,
      workspaceId: source.id,
    },
  });
});
