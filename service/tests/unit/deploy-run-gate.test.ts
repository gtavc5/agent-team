import { describe, expect, it } from "vitest";
import { RunGate } from "../../src/storage/run-gate";

describe("RunGate", () => {
  it("allows work initially and reversibly seals/unseals while open", () => {
    const gate = new RunGate();
    expect(gate.allowed).toBe(true);
    expect(gate.isSealed).toBe(false);
    expect(gate.isClosed).toBe(false);

    expect(gate.seal()).toBe(true);
    expect(gate.isSealed).toBe(true);
    expect(gate.allowed).toBe(false);

    gate.unseal();
    expect(gate.isSealed).toBe(false);
    expect(gate.allowed).toBe(true);
  });

  it("closes permanently, clears sealed, and rejects future seal calls", () => {
    const gate = new RunGate();
    expect(gate.seal()).toBe(true);
    gate.close();
    expect(gate.isClosed).toBe(true);
    expect(gate.isSealed).toBe(false);
    expect(gate.allowed).toBe(false);

    expect(gate.seal()).toBe(false);
    expect(gate.isSealed).toBe(false);
    gate.unseal();
    expect(gate.isClosed).toBe(true);
    expect(gate.allowed).toBe(false);
  });

  it("tracks pending promises across resolve and reject", async () => {
    const gate = new RunGate();
    let resolveA!: () => void;
    let rejectB!: (err: Error) => void;
    const a = gate.track(new Promise<void>((r) => (resolveA = r)));
    const b = gate.track(new Promise<void>((_r, rej) => (rejectB = rej)));
    expect(gate.pending).toBe(2);

    resolveA();
    await a;
    expect(gate.pending).toBe(1);

    rejectB(new Error("boom"));
    await expect(b).rejects.toThrow("boom");
    expect(gate.pending).toBe(0);
  });
});
