import asideEffort from "../corpus/aside-effort.json";
import { describe, expect, it } from "vitest";
import { resolveAsidePersona } from "../../../shared/aside";

describe("Aside parent effort", () => {
  it("uses the model preset only when the matching parent has no explicit level", () => {
    const { parent, joined } = asideEffort.live;
    const identity = { name: "Allen", avatar: "a", color: "#111" };
    const resolve = (effort: string | null | undefined, preset?: string) =>
      resolveAsidePersona({
        modelId: joined.model,
        parentAgents: [{ ...identity, model: parent.model, effort }],
        presets: preset ? [{ ...identity, model: joined.model, effort: preset }] : [],
        usedNames: new Set(),
      });
    expect(resolve(` ${parent.effort} `, "low")).toMatchObject({
      persona: { defaultEffort: parent.effort },
    });
    expect(resolve(parent.effort)).toMatchObject({ persona: { defaultEffort: parent.effort } });
    for (const unset of [null, undefined, "", "  "])
      expect(resolve(unset, "low")).toMatchObject({ persona: { defaultEffort: "low" } });
  });
});
