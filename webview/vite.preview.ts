import { resolve } from "node:path";
import type { Plugin } from "vite";
import { bundlePreview, previewProgramModule } from "../scripts/preview-program.ts";

export function previewProgram(): Plugin {
  return {
    name: "preview-program",
    load(id) {
      if (!previewProgramModule.test(id)) return;
      const { source, inputs } = bundlePreview(resolve(import.meta.dirname, ".."));
      for (const input of inputs) this.addWatchFile(input);
      return `export default ${JSON.stringify(source)}`;
    },
  };
}
