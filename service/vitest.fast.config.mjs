import { fastFiles, mixedFiles } from "../scripts/dev/test-tiers.mjs";
import { hostSlots, workerSlots } from "../scripts/dev/test-resources.mjs";
import unit from "./vitest.config.mjs";

// Cover core journeys and keep their operator/contributor entry points usable.
// Keep recorded abort and single crash here; repeated shutdown stress stays in Slow.
export default {
  ...unit,
  test: {
    ...unit.test,
    tagsFilter: ["!mixed-tier or fast"],
    maxWorkers: workerSlots(Math.min(5, Math.floor(hostSlots() / 2))),
    include: [...fastFiles.service, ...mixedFiles.service],
  },
};
