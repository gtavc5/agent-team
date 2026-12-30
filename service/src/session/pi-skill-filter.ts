import { realpathSync } from "node:fs";
import path from "node:path";
import type { PanelSessionRole } from "./pi-panel-folding";

export interface RoleSkillLike {
  name: string;
  filePath?: string;
  baseDir?: string;
}

export interface SkillFilterContext {
  role: PanelSessionRole;
  agentDir?: string;
  hostPiAgentDir?: string;
  piSubagentsRoot?: string;
  realpath?: (target: string) => string;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WINDOWS_UNC_RE = /^\\\\/;

function isWindowsStylePath(input: string): boolean {
  return WINDOWS_DRIVE_RE.test(input) || WINDOWS_UNC_RE.test(input);
}

function joinChild(base: string, child: string): string {
  return isWindowsStylePath(base) ? path.win32.join(base, child) : path.posix.join(base, child);
}

/**
 * Normalize POSIX or Windows paths into a comparable slash-separated form without losing UNC
 * prefixes or drive-letter case insensitivity when running cross-platform checks.
 */
function normalizeComparablePath(input: string): { text: string; caseInsensitive: boolean } {
  const win = isWindowsStylePath(input) || process.platform === "win32";
  if (win) {
    const normalized = path.win32.normalize(input).replace(/\\/g, "/").replace(/\/+$/, "");
    return { text: normalized.toLowerCase(), caseInsensitive: true };
  }
  const normalized = path.posix.normalize(input.replace(/\\/g, "/")).replace(/\/+$/, "");
  return { text: normalized, caseInsensitive: process.platform === "darwin" };
}

function tryRealpath(target: string, realpath: (value: string) => string): string | undefined {
  let current = target;
  const missing: string[] = [];
  const win = isWindowsStylePath(target);
  const pathImpl = win ? path.win32 : path.posix;
  for (;;) {
    try {
      const resolved = realpath(current);
      return missing.length ? pathImpl.join(resolved, ...missing.reverse()) : resolved;
    } catch {
      const parent = pathImpl.dirname(current);
      if (parent === current) return undefined;
      missing.push(pathImpl.basename(current));
      current = parent;
    }
  }
}

export function isPathUnder(
  targetPath: string,
  rootDir: string,
  realpath: (value: string) => string = realpathSync.native,
): boolean {
  if (!targetPath || !rootDir) return false;
  const targets = [targetPath];
  const roots = [rootDir];
  const realTarget = tryRealpath(targetPath, realpath);
  if (realTarget && realTarget !== targetPath) targets.push(realTarget);
  const realRoot = tryRealpath(rootDir, realpath);
  if (realRoot && realRoot !== rootDir) roots.push(realRoot);

  for (const t of targets) {
    const normTarget = normalizeComparablePath(t);
    for (const r of roots) {
      const normRoot = normalizeComparablePath(r);
      const lhs = normRoot.caseInsensitive ? normTarget.text.toLowerCase() : normTarget.text;
      const rhs = normRoot.caseInsensitive ? normRoot.text.toLowerCase() : normRoot.text;
      if (!rhs) continue;
      if (lhs === rhs || lhs.startsWith(`${rhs}/`)) return true;
    }
  }
  return false;
}

function isPiSubagentsSkill(
  skillPath: string,
  subagentsSkillsRoot: string | undefined,
  realpath: (value: string) => string,
): boolean {
  if (subagentsSkillsRoot && isPathUnder(skillPath, subagentsSkillsRoot, realpath)) return true;
  const candidates = [skillPath];
  const resolved = tryRealpath(skillPath, realpath);
  if (resolved && resolved !== skillPath) candidates.push(resolved);
  return candidates.some((candidate) =>
    normalizeComparablePath(candidate).text.toLowerCase().includes("/pi-subagents/skills/"),
  );
}

/**
 * Filter Pi `options.skills` by session role without touching files on disk.
 *
 * - Standalone `chat` (and `unknown`) keep all skills, including personal host skills, managed
 *   skills, and `pi-subagents` skills.
 * - Project roles (`lead`, `reporting_worker`, `isolated_reporting_worker`, `unreported`) and
 *   `aside` keep all workspace/repo skills and YAAT `managed-skills/*`, while hiding personal
 *   global host skills from `<agentDir>/skills` (and `<hostPiAgentDir>/skills` across symlinks).
 * - `isolated_reporting_worker` and read-only `aside` also exclude `pi-subagents/skills/*`
 *   (e.g. `council-mode`).
 */
export function filterRoleSkills<T extends RoleSkillLike>(
  skills: readonly T[],
  context: SkillFilterContext,
): T[] {
  const { role, agentDir, hostPiAgentDir, piSubagentsRoot } = context;
  if (role === "chat" || role === "unknown") return [...skills];

  const realpath = context.realpath ?? realpathSync.native;
  const managedRoot = agentDir ? joinChild(agentDir, "managed-skills") : undefined;
  const personalRoots = [
    agentDir ? joinChild(agentDir, "skills") : undefined,
    hostPiAgentDir ? joinChild(hostPiAgentDir, "skills") : undefined,
  ].filter((value): value is string => Boolean(value));
  const subagentsSkillsRoot = piSubagentsRoot ? joinChild(piSubagentsRoot, "skills") : undefined;
  const excludeSubagentsSkills = role === "isolated_reporting_worker" || role === "aside";

  return skills.filter((skill) => {
    const skillPath = skill.filePath || skill.baseDir || "";
    if (!skillPath) return true;
    if (managedRoot && isPathUnder(skillPath, managedRoot, realpath)) return true;
    if (personalRoots.some((root) => isPathUnder(skillPath, root, realpath))) return false;
    if (excludeSubagentsSkills && isPiSubagentsSkill(skillPath, subagentsSkillsRoot, realpath)) {
      return false;
    }
    return true;
  });
}
