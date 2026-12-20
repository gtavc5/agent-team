import { expect, it } from "vitest";
import { parseMeminfo, parseVmStat } from "../../src/server/system";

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

it("reads physical memory pressure in native page and KiB units", () => {
  expect(parseVmStat(vmStat, memTotal)).toBe(639044 * 16384);
  expect(parseVmStat(vmStat.replace("16384", "4096"), memTotal)).toBe(639044 * 4096);
  expect(parseMeminfo(meminfo, memTotal)).toBe(8 * GiB);
  expect(parseMeminfo("MemTotal: 30 kB", memTotal)).toBeNull();
  expect(parseVmStat(vmStat.replace("71808.", "-71808."), memTotal)).toBeNull();
});
