import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { pilotServer } from "../../service/tests/e2e/pilot-server";
import { AppServerPlayer, readRecording, recordingPath } from "../../service/tests/snap/harness";
import { CodexSession } from "../../service/src/session/codex";
import type { RpcMessage } from "../../service/src/session/codex-rpc";
import { savedAgent } from "../../service/tests/unit/helpers/seeded-server";
import { connectHub, reconnectHub } from "./helpers/hub";
import { App } from "../src/App";

async function runCodexJourney(
  id: string,
  extra: Partial<Parameters<typeof pilotServer>[0] extends (r: string) => (infer W)[] ? W : never>,
  body: (ctx: {
    player: AppServerPlayer;
    server: Parameters<Parameters<typeof pilotServer>[1]>[1];
    hub: ReturnType<typeof connectHub>;
    app: ReturnType<typeof render>;
    remount: () => ReturnType<typeof render>;
  }) => Promise<void>,
) {
  const player = new AppServerPlayer();
  try {
    CodexSession.hooks = { transport: () => player.connect() };
    await pilotServer(
      (root) => {
        const agent = savedAgent("codex-agent", "Codex", root);
        agent.model = agent.session.config.model = "gpt-6-astra[1m]";
        return [
          {
            id,
            name: id,
            project: id,
            hostId: "local",
            cwd: root,
            createdAt: 1,
            agents: [agent],
            messages: [],
            ...extra,
          },
        ];
      },
      async (origin, server) => {
        const hub = connectHub(origin, id);
        let app = render(<App />);
        const remount = () => {
          app.unmount();
          app = render(<App />);
          return app;
        };
        try {
          await expect.poll(() => hub.hydrated.has(hub.sockets[0]), { timeout: 4000 }).toBe(true);
          await body({ player, server, hub, app, remount });
          player.close();
        } finally {
          app.unmount();
          hub.close();
        }
      },
    );
  } finally {
    player.close();
    CodexSession.hooks = null;
  }
}

it("applies global Fast across sessions at Codex admission and keeps the admitted tier on reconnect", async () => {
  const id = "fast-journey";
  await runCodexJourney(id, {}, async ({ player, server, app, remount }) => {
    // A restored model may still support Fast even when absent from today's picker.
    const input = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(input, { target: { value: "/" } });
    expect(within(app.getByRole("listbox", { name: "Commands" })).getByText("/fast")).toBeTruthy();
    fireEvent.change(input, { target: { value: "" } });
    const target = server["registry"].root(id)!;
    const hub = server["workspaceHub"];
    const control = hub.makeWorkspace("Control", target.cwd);
    hub.addAgentTo(control, "Control", "gpt-6.3-astra[1m]", "", "");
    const snapshot = () => hub.initPayload("test", false).globalFast;
    const now = Date.now();
    const reset = now + 3600000;
    const quota = (name: string, observedAt: number, times: number[]) =>
      server["quota"].accept({
        provider: "native-codex",
        availability: "available",
        observedAt,
        groups: [
          {
            name,
            windows: times.map((resetsAt, i) => ({ label: String(i), usedPct: 25, resetsAt })),
          },
        ],
      });
    quota("codex", now - 3600000, [now + 10000]);
    quota("other", now, [now + 20000]);
    const historyLength = control.messages.length;
    const fast = async (text: string, feedback: RegExp) => {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
      await expect.poll(() => input.value).toBe("");
      expect(target.messages).toHaveLength(0);
      await app.findByText(feedback);
    };
    await fast("/fast on", /Local Fast on/);
    await fast("/fast off", /Local Fast off/);
    await fast("/fast reset", /No current Codex quota reset/);
    quota("codex", Date.now(), [now - 1, now + 7200000]);
    await control.sendMessage("/fast reset");
    expect(snapshot()).toEqual({ source: "reset", until: now + 7200000 });
    await app.findByRole("button", { name: /^Fast · All sessions/ });
    expect(app.queryByText(/No current Codex quota reset/)).toBeNull();
    await fast("/fast on", /Local Fast on/);
    expect(app.queryByRole("button", { name: /^Fast · All sessions/ })).toBeNull();
    await fast("/fast", /Local Fast off. Global Fast remains on/);
    expect(snapshot()?.until).toBe(now + 7200000);
    quota("codex", Date.now(), [now + 7200000, reset]);
    expect(snapshot()?.until).toBe(reset);
    await control.sendMessage("/fast 8h");
    expect(control.messages).toHaveLength(historyLength);
    quota("codex", Date.now(), [reset]);
    expect(snapshot()?.until).toBeGreaterThanOrEqual(now + 8 * 3600000);
    expect(snapshot()?.until).toBeLessThanOrEqual(Date.now() + 8 * 3600000);
    for (const w of [control, target]) expect(w.getInfo(false).agents[0].fast).toBe(false);
    const tape = readRecording(recordingPath("codex", "steer-late-command"));
    for (const entry of tape.entries) {
      if ("step" in entry && entry.step.op === "send") void target.sendMessage(entry.step.text);
      if ("sent" in entry) {
        const write = entry.sent as RpcMessage;
        await player.expect(write, "Fast admission", 4000);
        if (write.method === "thread/start" || write.method === "turn/start") {
          expect(player.sent.at(-1)?.params).toMatchObject({ serviceTier: "priority" });
        }
        if (write.method === "turn/start") {
          await control.sendMessage("/fast on");
          expect(control.getInfo(false).agents[0].fast).toBe(true);
          await control.sendMessage("/fast off");
          expect(control.messages).toHaveLength(historyLength);
          await app.findByText("Global Fast is off.");
          expect(control.getInfo(false).agents[0].fast).toBe(false);
          expect(snapshot()).toBeNull();
        }
      }
      if ("frame" in entry) {
        const frame = entry.frame as RpcMessage;
        player.play(frame);
        if (frame.method === "turn/started") break;
      }
    }
    await app.findByTitle("Fast mode");
    await remount().findByTitle("Fast mode");
  });
});

it("promotes, cancels, and preserves a queued Lead message across Stop on a recorded Codex tape", async () => {
  const tape = readRecording(recordingPath("codex", "steer-interrupt"));
  const id = "worker-stop-journey";
  await runCodexJourney(
    id,
    { projectLink: { projectId: "stop-proj", role: "worker" } },
    async ({ player, server, hub, app }) => {
      const input = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
      const ws = server["registry"].root(id)!;
      const leadOrigin = { workspaceId: "lead-ws", name: "Lead", role: "lead" as const };
      const row = async (text: string) =>
        within((await app.findByText(text, { exact: true })).closest<HTMLElement>("[id^=msg-]")!);
      let leadText = "";
      for (const entry of tape.entries) {
        if ("step" in entry && entry.step.op === "send" && !entry.step.requeued) {
          if (entry.step.i === 0) {
            fireEvent.change(input, { target: { value: entry.step.text } });
            fireEvent.keyDown(input, { key: "Enter" });
            await expect.poll(() => input.value).toBe("");
          } else {
            leadText = entry.step.text;
            fireEvent.change(input, { target: { value: "Earlier user note" } });
            fireEvent.keyDown(input, { key: "Enter" });
            await expect.poll(() => input.value).toBe("");
            expect(ws.deliver(leadText, leadOrigin, `[From the project lead]\n\n${leadText}`)).toBe(
              "queued",
            );
            expect(
              ws.deliver("Discard me", leadOrigin, "[From the project lead]\n\nDiscard me"),
            ).toBe("queued");
            expect(
              ws.deliver("Still queued", leadOrigin, "[From the project lead]\n\nStill queued"),
            ).toBe("queued");
            const checkAffordances = async () => {
              const target = await row(leadText);
              await target.findByRole("button", { name: "Send into current turn" });
              expect(target.getByTitle("Remove from queue")).toBeTruthy();
            };
            await checkAffordances();
            await reconnectHub(hub.sockets[0]);
            await expect.poll(() => hub.hydrated.has(hub.sockets[1]), { timeout: 4000 }).toBe(true);
            await checkAffordances();
            fireEvent.change(input, { target: { value: "local draft" } });
            fireEvent.click((await row("Discard me")).getByTitle("Remove from queue"));
            await expect.poll(() => app.queryByText("Discard me")).toBeNull();
            expect(input.value).toBe("local draft");
            ws.cancelQueued(ws.messages.find((m) => m.content === "Earlier user note")!.id);
          }
        } else if ("step" in entry && entry.step.op === "interrupt") {
          fireEvent.click(await screen.findByRole("button", { name: "Stop Codex" }));
        } else if ("sent" in entry) {
          const write = entry.sent as RpcMessage;
          if (write.method === "turn/steer") {
            fireEvent.click(
              await (await row(leadText)).findByRole("button", { name: "Send into current turn" }),
            );
            await (await row(leadText)).findByText("steering");
            expect(input.value).toBe("local draft");
          }
          await player.expect(write, `Hub ${write.method ?? "write"}`, 4000);
          if (write.method === "turn/start" && leadText) {
            // The promoted input was dispatching at Stop. Check the plain queued message
            // once the interrupted turn has settled, before the tape runs out.
            const queued = ws.messages.find((m) => m.content === "Still queued");
            expect(queued?.status).toBe("queued");
            ws.cancelQueued(queued!.id);
          }
        } else if ("frame" in entry) {
          player.play(entry.frame as RpcMessage);
        }
      }
      player.finish();
      await app.findByText(/banana/i, { selector: ".message-content *" });
      const starts = player.sent.filter((m) => m.method === "turn/start");
      expect(starts).toHaveLength(2);
      expect((starts[1].params as { input: Array<{ text: string }> }).input[0].text).toBe(
        `[From the project lead]\n\n${leadText}`,
      );
      expect(ws.messages.find((m) => m.content === leadText)?.status).toBe("done");
    },
  );
});
