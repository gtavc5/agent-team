import { fastFiles, mixedFiles } from "../scripts/dev/test-tiers.mjs";
import { hostSlots, workerSlots } from "../scripts/dev/test-resources.mjs";
import unit from "./vitest.config.ts";

// Exercise composer/session and reconnect contracts in jsdom, not Chromium.
export default {
  ...unit,
  test: {
    ...unit.test,
    maxWorkers: workerSlots(Math.min(5, Math.ceil(hostSlots() / 2))),
    tagsFilter: ["!mixed-tier or fast"],
    include: [...fastFiles.webview, ...mixedFiles.webview],
  },
};
