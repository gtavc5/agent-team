import * as fs from "fs";
import * as path from "path";
import { yaatLayout, type YaatLayout, ensurePrivateDir } from "../storage/layout";
import { writeAtomicJson } from "../storage/atomic-write";

// A project: one repository (with any worktrees, on any disk) that a lead
// agent looks after. Its external memory lives here, in the server's data
// directory, not in the repository: structured objectives (objectives.ts)
// and free-form notes the lead (or its subagents) keep as markdown files.
//
//   projects/<id>/project.json
//   projects/<id>/objectives/<area>/<name>.toml
//   projects/<id>/issues/<module>.toml
//   projects/<id>/notes/*.md

export interface Project {
  schemaVersion: 2;
  status: "active" | "sealed";
  sealedAt?: number | null;
  sealedReason?: string | null;
  lead: ProjectLead | null;
  leadHistory?: ProjectLead[];
  hostDirs?: Record<string, string[]>;
  id: string;
  name: string;
  root: string | null;
  leadWorkspaceId: string | null;
  createdAt: number;
  // Filed away with its sessions: the sidebar keeps it apart, the lead is
  // still there to ask.
  archivedAt?: number | null;
}

export interface ProjectLead {
  hostId: string;
  workspaceId: string;
}

// Shared listing machinery; each store supplies its own malformed-file entries and parser.
export function listCachedProjectFiles<T extends { id: string }>(
  cache: Map<string, { key: string; value: T }>,
  files: Array<{ file: string; before?: T; invalid?: T; read: () => T }>,
): T[] {
  const out: T[] = [];
  const present = new Set<string>();
  for (const { file, before, invalid, read } of files) {
    if (before !== undefined) {
      out.push(before);
      continue;
    }
    let key: string;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      continue;
    }
    present.add(file);
    const cached = cache.get(file);
    const value = invalid ?? (cached?.key === key ? cached.value : read());
    if (invalid === undefined && cached?.key !== key) cache.set(file, { key, value });
    out.push(value);
  }
  for (const file of cache.keys()) if (!present.has(file)) cache.delete(file);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export class ProjectStore {
  private readonly layout: YaatLayout;
  private projects = new Map<string, Project>();

  constructor(baseDir: string) {
    this.layout = yaatLayout(baseDir);
    const { projectsDir, root } = this.layout;
    if (!fs.existsSync(projectsDir)) return;
    ensurePrivateDir(projectsDir, root);
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(this.projectDir(entry.name), "project.json");
      if (!fs.existsSync(file)) continue;
      try {
        const p = JSON.parse(fs.readFileSync(file, "utf-8")) as Omit<Project, "schemaVersion"> & {
          schemaVersion?: number;
        };
        if (p.schemaVersion === undefined || p.schemaVersion === 1) {
          this.save({
            ...p,
            schemaVersion: 2,
            status: "active",
            lead: p.leadWorkspaceId ? { hostId: "local", workspaceId: p.leadWorkspaceId } : null,
          });
        } else if (p.schemaVersion === 2) {
          this.projects.set(p.id, {
            ...p,
            schemaVersion: 2,
            leadWorkspaceId: p.lead?.workspaceId ?? null,
          });
        } else {
          throw new Error(`Unsupported project schemaVersion: ${p.schemaVersion}`);
        }
      } catch (e) {
        console.error(`[projects] ${file} unreadable; the project is skipped`, e);
      }
    }
  }

  list(): Project[] {
    return [...this.projects.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): Project | undefined {
    return this.projects.get(id);
  }

  notesDir(id: string): string {
    return path.join(this.projectDir(id), "notes");
  }

  objectivesDir(id: string): string {
    return path.join(this.projectDir(id), "objectives");
  }

  issuesDir(id: string): string {
    return path.join(this.projectDir(id), "issues");
  }

  projectDir(id: string): string {
    return this.layout.projectDir(id);
  }

  create(name: string, root: string | null): Project {
    const id = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const project: Project = {
      schemaVersion: 2,
      id,
      name,
      root,
      status: "active",
      lead: null,
      leadWorkspaceId: null,
      createdAt: Date.now(),
    };
    try {
      for (const dir of [this.notesDir(id), this.objectivesDir(id)])
        ensurePrivateDir(dir, this.layout.root);
      this.save(project);
    } catch (e) {
      this.remove(id);
      throw e;
    }
    return project;
  }

  save(project: Project): void {
    project.leadWorkspaceId = project.lead?.workspaceId ?? null;
    ensurePrivateDir(this.projectDir(project.id), this.layout.root);
    writeAtomicJson(path.join(this.projectDir(project.id), "project.json"), project);
    this.projects.set(project.id, project);
  }

  // Drops the project with its objectives and notes.
  remove(id: string): void {
    this.projects.delete(id);
    fs.rmSync(this.layout.projectDir(id), { recursive: true, force: true });
  }
}
