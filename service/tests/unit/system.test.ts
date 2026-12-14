import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import * as os from "os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseMeminfo, parseVmStat, SystemMonitor } from "../../src/server/system";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
vi.mock("os", async (importOriginal) => ({
  ...(await importOriginal<typeof os>()),
  platform: vi.fn(),
  totalmem: vi.fn(),
  freemem: vi.fn(),
}));

const GiB = 1024 ** 3;
const memTotal = 16 * GiB;
const vmStat = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     5811.
Pages active:                                 404940.
Pages inactive:                               404287.
Pages speculative:                               239.
Pages throttled:                                   0.
Pages wired down:                             129474.
Pages purgeable:                                8973.
"Translation faults":                       79634474.
File-backed pages:                            362731.
Anonymous pages:                              446735.
Pages stored in compressor:                   200037.
Pages occupied by compressor:                  71808.
Pageouts:                                     165206.
`;
const meminfo = `MemTotal:       16777216 kB
MemFree:          601123 kB
MemAvailable:    8388608 kB
Buffers:          100050 kB
Cached:          4213500 kB
`;

describe("parseVmStat", () => {
  it("uses the reported page size and physical compressor occupancy, not file cache", () => {
    expect(parseVmStat(vmStat, memTotal)).toBe(639044 * 16384);
    expect(parseVmStat(vmStat.replace("16384", "4096"), memTotal)).toBe(639044 * 4096);
  });

  it.each([
    "Mach Virtual Memory Statistics",
    "Anonymous pages",
    "Pages purgeable",
    "Pages wired down",
    "Pages occupied by compressor",
  ])("rejects missing %s", (field) => {
    expect(
      parseVmStat(
        vmStat
          .split("\n")
          .filter((line) => !line.startsWith(`${field}:`))
          .join("\n"),
        memTotal,
      ),
    ).toBeNull();
  });

  it.each([
    ["16384", "0"],
    ["16384", "unknown"],
    ["446735.", "446735oops"],
    ["71808.", "-71808."],
    ["129474.", "9007199254740992."],
  ])("rejects malformed values (%s → %s)", (from, to) => {
    expect(parseVmStat(vmStat.replace(from, to), memTotal)).toBeNull();
  });

  it("preserves counts above the 32-bit range", () => {
    expect(parseVmStat(vmStat.replace("446735.", "4294967296."), 128 * 1024 * GiB)).toBe(
      4295159605 * 16384,
    );
  });

  it("subtracts excess purgeable pages before clamping the final total", () => {
    expect(parseVmStat(vmStat.replace("8973.", "500000."), memTotal)).toBe(148017 * 16384);
    expect(parseVmStat(vmStat.replace("8973.", "1000000."), memTotal)).toBe(0);
  });

  it("clamps the result to total physical memory", () => {
    expect(parseVmStat(vmStat, GiB)).toBe(GiB);
  });
});

describe("parseMeminfo", () => {
  it("uses MemAvailable rather than MemFree and converts from KiB to bytes", () => {
    expect(parseMeminfo(meminfo, memTotal)).toBe(8 * GiB);
  });

  it.each([
    "MemTotal: 12345 kB",
    "MemAvailable: 12345 kB",
    "MemTotal: 30 kB\nMemAvailable: 5 MB",
    "MemTotal: 30 kB\nMemAvailable: 5.5 kB",
    "MemTotal: 30 kB\nMemAvailable: -5 kB",
    "MemTotal: 30 kB\nMemAvailable:\n5 kB",
  ])("rejects missing or invalid counters in %j", (text) => {
    expect(parseMeminfo(text, memTotal)).toBeNull();
  });

  it("keeps the result within zero and total memory", () => {
    expect(parseMeminfo(meminfo.replace("8388608", "16777217"), memTotal)).toBe(0);
    expect(parseMeminfo(meminfo.replace("8388608", "0"), memTotal)).toBe(memTotal);
  });
});

describe("SystemMonitor memory sampling", () => {
  const fallback = memTotal - GiB;
  const readMeminfo = vi.mocked(readFile);

  beforeEach(() => {
    readMeminfo.mockReset();
    vi.mocked(os.totalmem).mockReturnValue(memTotal);
    vi.mocked(os.freemem).mockReturnValue(GiB);
  });

  it("falls back for missing MemAvailable or unreadable meminfo without retaining stale samples", async () => {
    vi.mocked(os.platform).mockReturnValue("linux");
    readMeminfo
      .mockResolvedValueOnce(meminfo)
      .mockResolvedValueOnce("MemTotal: 16777216 kB")
      .mockResolvedValueOnce(meminfo)
      .mockRejectedValueOnce(new Error("EACCES"))
      .mockResolvedValue(meminfo);
    const monitor = new SystemMonitor();
    expect(monitor.snapshot().memUsed).toBe(fallback);
    await setImmediate();
    expect(monitor.snapshot().memUsed).toBe(8 * GiB);
    await setImmediate();
    expect(monitor.snapshot().memUsed).toBe(fallback);
    await setImmediate();
    expect(monitor.snapshot().memUsed).toBe(8 * GiB);
    await setImmediate();
    expect(monitor.snapshot().memUsed).toBe(fallback);
  });

  it("does not pair a container meminfo sample with the host memory total", async () => {
    vi.mocked(os.platform).mockReturnValue("linux");
    readMeminfo.mockResolvedValue("MemTotal: 2097152 kB\nMemAvailable: 0 kB\n");
    const monitor = new SystemMonitor();
    monitor.snapshot();
    await setImmediate();
    expect(monitor.snapshot()).toMatchObject({ memTotal, memUsed: fallback });
  });

  it.each(["win32", "freebsd"] as const)("uses the OS fallback on %s", (platform) => {
    vi.mocked(os.platform).mockReturnValue(platform);
    expect(new SystemMonitor().snapshot()).toMatchObject({ memTotal, memUsed: fallback });
  });
});
