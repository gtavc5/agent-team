import { diskSpelling } from "../storage/path-identity";
import { genId } from "../storage/id";
import * as fs from "fs";
import * as path from "path";
import {
  yaatLayout,
  type YaatLayout,
  ensurePrivateDir,
  privateDirectoryExists,
  PROJECT_INSTRUCTIONS_FILE,
} from "../storage/layout";
import { writeAtomicJson } from "../storage/atomic-write";
import { readBounded } from "../storage/regular";

// A project: one repository (with any worktrees, on any disk) that a lead
// agent looks after. Its external memory lives here, in the server's data
// directory, not in the repository: structured objectives (objectives.ts)
// and free-form notes the lead (or its subagents) keep as markdown files.
//
//   projects/<id>/project.json
//   projects/<id>/AGENTS.md (optional private project instructions)
//   projects/<id>/objectives/<area>/<name>.toml
//   projects/<id>/issues/<module>.toml
//   projects/<id>/notes/*.md

const instructionByteLimit = 32 * 1024;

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
  // Last explicit restore timestamp so a restored project gets a fresh
  // archive_after_days grace window even without a lead or new messages.
  restoredAt?: number | null;
}

import type { ProjectLead } from "../../../shared/workspace-types";
export type { ProjectLead };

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

  isDeleted(id: string): boolean {
    // Unreadable project records cannot authorize discarding queued work.
    return !this.projects.has(id) && !privateDirectoryExists(this.projectDir(id), this.layout.root);
  }

  require(id: string): Project {
    const project = this.get(id);
    if (!project) throw new Error(`No project ${id}`);
    return project;
  }

  resolveProject(projectId: string | undefined, project?: string): Project {
    if (project === undefined) {
      if (projectId === undefined) throw new Error("A project name or id is required");
      return this.require(projectId);
    }
    const all = this.list();
    if (project !== "*") {
      const byId = all.find((p) => p.id === project);
      if (byId) return byId;
      const name = project.toLowerCase();
      const named = all.filter((p) => p.name.toLowerCase() === name);
      if (named.length === 1) return named[0];
      if (named.length > 1)
        throw new Error(`"${project}" names ${named.length} projects; give the id: ${choices()}`);
    }
    throw new Error(
      project === "*"
        ? `"*" is not supported here; give a project name or id: ${choices()}`
        : `No project "${project}": ${choices()}`,
    );

    function choices(): string {
      return all.map((p) => `${p.id} "${p.name}"`).join(", ");
    }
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

  localInstructions(id: string): { file: string; text: string } | undefined {
    const dir = this.projectDir(id);
    const file = path.join(dir, PROJECT_INSTRUCTIONS_FILE);
    const skip = (reason: string) => {
      const text = `Skipped ${file}: ${reason}`;
      console.warn(`[projects] ${text}`);
      return { file, text };
    };
    const oversized = `it exceeds the ${instructionByteLimit}-byte limit. Shorten the file and reopen the session.`;
    try {
      if (!privateDirectoryExists(dir, this.layout.root)) return;
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      if (!stat.isFile()) return skip("expected a readable, regular UTF-8 file.");
      const { bytes } = readBounded(file, instructionByteLimit, oversized);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.trim()) return { file, text };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      return skip(
        error instanceof Error && error.message === oversized
          ? oversized
          : "expected a readable, regular UTF-8 file.",
      );
    }
  }

  draft(name: string, root: string | null): Project {
    return {
      schemaVersion: 2,
      id: genId("proj"),
      name,
      root: root && diskSpelling(root),
      status: "active",
      lead: null,
      leadWorkspaceId: null,
      createdAt: Date.now(),
    };
  }

  create(name: string, root: string | null): Project {
    const project = this.draft(name, root);
    const { id } = project;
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
    this.publish(project);
  }

  publish(project: Project): void {
    this.projects.set(project.id, project);
  }

  // Drops the project with its objectives and notes.
  remove(id: string): void {
    this.projects.delete(id);
    fs.rmSync(this.layout.projectDir(id), { recursive: true, force: true });
  }
}
