export const loadMemoryPanel = () =>
  import("./MemoryPanel").then((m) => ({ default: m.MemoryPanel }));
