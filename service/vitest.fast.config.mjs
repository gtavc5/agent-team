import { fastFiles, mixedFiles } from "../scripts/dev/test-tiers.mjs";
import { workerSlots } from "../scripts/dev/test-resources.mjs";
import unit from "./vitest.config.mjs";

// Cover core journeys and keep their operator/contributor entry points usable.
// Keep recorded abort and single crash here; repeated shutdown stress stays in Slow.
export default {
  ...unit,
  test: {
    ...unit.test,
    tagsFilter: ["!mixed-tier or fast"],
    maxWorkers: Math.max(1, Math.min(5, Math.floor(workerSlots() / 2))),
    include: [...fastFiles.service, ...mixedFiles.service],
  },
};
