import { tPanel, type PanelMessageKey } from "../ui/i18n/panels";
import type {
  AgentInfo,
  Objective,
  ObjectiveTask,
  Project,
  RunState,
  Workspace,
} from "../domain/client";

type Rgb = readonly [number, number, number];

// Mirrors the light/dark surface tokens in webview/src/ui/base.css.
// A 4.55 target leaves room for the browser's 8-bit color-mix rounding.
const NAME_THEMES = {
  light: {
    text: [0x25, 0x2a, 0x32],
    surfaces: ["ffffff", "f2f2f2", "f7f8fa"],
    highlight: ["0099ff", "ffffff"],
  },
  dark: {
    text: [0xdf, 0xdf, 0xdf],
    surfaces: ["1b1b1d", "141416", "242428", "2e2e33"],
    highlight: ["0099ff", "1b1b1d"],
  },
} as const;

function hexRgb(hex: string): Rgb {
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ];
}

function profileRgb(color: string): { hex: string; rgb: Rgb } | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return null;
  const hex = match[1].length === 3 ? [...match[1]].map((c) => c + c).join("") : match[1];
  return { hex: `#${hex.toLowerCase()}`, rgb: hexRgb(hex) };
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((byte) => {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function mixRgb(rgb: Rgb, anchor: Rgb, weight: number): Rgb {
  const channel = (i: 0 | 1 | 2) =>
    Math.round((rgb[i] * weight + anchor[i] * (100 - weight)) / 100);
  return [channel(0), channel(1), channel(2)];
}

function nameWeight(rgb: Rgb, theme: (typeof NAME_THEMES)[keyof typeof NAME_THEMES]): number {
  const surfaces = [
    ...theme.surfaces.map(hexRgb),
    // The peak of .message-highlight's 22% accent overlay on bg-primary.
    mixRgb(hexRgb(theme.highlight[0]), hexRgb(theme.highlight[1]), 22),
  ];
  let best = 0;
  // Check every integer instead of assuming a mixed hue's luminance is
  // monotonic. This bounds every opaque sRGB profile, not just the presets.
  for (let weight = 0; weight <= 100; weight += 1) {
    const mixed = mixRgb(rgb, theme.text, weight);
    if (surfaces.every((surface) => contrast(mixed, surface) >= 4.55)) best = weight;
  }
  return best;
}

const nameColors = new Map<string, string>();

// Preserve as much profile identity as WCAG 4.5:1 permits on every theme
// surface. Unsupported or translucent input falls back to readable text.
export function agentNameColor(color: string): string {
  const profile = profileRgb(color);
  if (!profile) return "var(--text-primary)";
  let result = nameColors.get(profile.hex);
  if (!result) {
    // One weight must be safe in both themes: this also works in Canvas and
    // browsers without light-dark(), while the text anchor still follows the theme.
    const weight = Math.min(
      nameWeight(profile.rgb, NAME_THEMES.light),
      nameWeight(profile.rgb, NAME_THEMES.dark),
    );
    result = `color-mix(in srgb, ${profile.hex} ${weight}%, var(--text-primary))`;
    nameColors.set(profile.hex, result);
  }
  return result;
}

// Effective run state of an agent. Servers that predate `state` only send
// the busy flag, so derive from it.
export function agentState(a: AgentInfo): RunState {
  if (a.state) return a.state;
  return a.busy ? "working" : "idle";
}

export type SessionState = "working" | "waiting" | "idle" | "archived";

// The busiest state among a session's agents.
export function sessionState(w: Workspace): SessionState {
  if (w.archivedAt != null) return "archived";
  const states = w.agents.map(agentState);
  for (const s of ["working", "waiting"] as const) if (states.includes(s)) return s;
  return "idle";
}

// agent_busy can arrive before the explicit state leaves idle. Preserve that
// signal for activity indicators without changing delivery queue admission.
export function isAgentWorking(agent: AgentInfo): boolean {
  return !!agent.busy || agentQueues(agent);
}

export function workspaceStatus(ws: Workspace, asideBusy = false) {
  if (ws.archivedAt != null) return "idle";
  if (ws.agents.some((agent) => agent.busy)) return "working";
  const state = sessionState(ws);
  if (state === "working" || state === "waiting") return state;
  return asideBusy ? "aside" : "idle";
}

// "Something is going on": the agent is in a turn, or background work will
// re-invoke it. Drives the sidebar pulse and the archive guard.
export function isAgentActive(a: AgentInfo): boolean {
  const s = agentState(a);
  return s === "working" || s === "waiting";
}

// Only a turn in progress makes the composer queue instead of send: waiting
// agents accept a new prompt immediately.
export function agentQueues(a: AgentInfo): boolean {
  return agentState(a) === "working";
}

// A waiting agent may only own background work. The square targets turns and their retries.
export function canInterruptTurn(a: AgentInfo): boolean {
  return !!(
    a.networkWaiting ||
    a.retryPending ||
    agentQueues(a) ||
    (a.busy && a.lastStreamAt != null)
  );
}

// Label for the header pill: one word per state. Working keeps its short
// activity ("compacting context").
export function pillLabel(a: AgentInfo, connected: boolean): string {
  const s = agentState(a);
  if (s === "working") return a.activity ?? tPanel("stateWorking");
  if (s === "waiting") return tPanel("stateWaiting");
  return tPanel(connected ? "stateOnline" : "stateOffline");
}

// Full label for the message header: includes the activity text.
export function stateLabel(a: AgentInfo, connected: boolean): string {
  const s = agentState(a);
  if (s === "working") return a.activity ?? tPanel("stateWorking");
  if (s === "waiting") return a.activity ?? tPanel("stateWaitingFull");
  return tPanel(connected ? "stateOnline" : "stateOffline");
}

// The branch a project usually sits on: not worth a word on every row.
export const DEFAULT_BRANCH = /^(main|master)$/;

// What the side panels cover: every session of the active workspace's
// project (lead first, then the most recently active), or the workspace on
// its own.
export function scopeSessions(
  active: Workspace | undefined,
  workspaces: Workspace[],
  project: Project | undefined,
): Workspace[] {
  if (!active) return [];
  if (!project) return [active];
  const last = (w: Workspace) => w.lastMessageAt ?? w.createdAt;
  return workspaces
    .filter((w) => w.projectLink?.projectId === project.id)
    .sort(
      (a, b) =>
        Number(b.projectLink?.role === "lead") - Number(a.projectLink?.role === "lead") ||
        last(b) - last(a),
    );
}

// What a session is doing on the board: the objectives it is linked to, and
// the task it carries out in each, if any.
export function sessionWork(
  sessionId: string,
  objectives: Array<Objective | { id: string; error: string }>,
): Array<{ objective: Objective; task?: ObjectiveTask }> {
  const out: Array<{ objective: Objective; task?: ObjectiveTask }> = [];
  for (const o of objectives) {
    if ("error" in o || o.archived) continue;
    const task = o.tasks.find((t) => t.session === sessionId && t.state !== "done");
    if (task || o.sessions.includes(sessionId)) out.push({ objective: o, ...(task && { task }) });
  }
  return out;
}

const STATE_COUNT_KEY: Record<"working" | "waiting", PanelMessageKey> = {
  working: "stateCountWorking",
  waiting: "stateCountWaiting",
};

// "2 working, 1 waiting", or "idle": the counts of sessions (or agents, for
// a single workspace) by state, busiest first.
export function stateSummary(states: SessionState[]): string {
  const order: Array<"working" | "waiting"> = ["working", "waiting"];
  const parts = order
    .map((s) => [s, states.filter((x) => x === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => tPanel(STATE_COUNT_KEY[s], { count: n }));
  return parts.length ? parts.join(tPanel("listSeparator")) : tPanel("stateIdle");
}

// Under a panel's title: whose sessions, how many, and what they do; for a
// workspace on its own, what its agents do.
export function scopeSummary(sessions: Workspace[], project: Project | undefined): string {
  if (!project) {
    const w = sessions[0];
    if (!w) return "";
    if (w.archivedAt != null) return tPanel("scopeWorkspaceArchived", { name: w.name });
    const n = w.agents.length;
    const agents = tPanel(n === 1 ? "scopeAgentCountOne" : "scopeAgentCountMany", { count: n });
    return tPanel("scopeSummary", {
      name: w.name,
      count: agents,
      state: stateSummary(w.agents.map(agentState)),
    });
  }
  const live = sessions.filter((w) => w.archivedAt == null);
  const count = tPanel(live.length === 1 ? "scopeSessionCountOne" : "scopeSessionCountMany", {
    count: live.length,
  });
  return tPanel("scopeSummary", {
    name: project.name,
    count,
    state: stateSummary(live.map(sessionState)),
  });
}

// Within its project a session goes by what follows the project's name
// ("clice · lead" is the lead).
export function sessionName(w: Workspace, project: Project | undefined): string {
  const prefix = project ? `${project.name} · ` : null;
  return prefix && w.name.startsWith(prefix) && w.name.length > prefix.length
    ? w.name.slice(prefix.length)
    : w.name;
}

export function sessionFields(ws: Workspace, project?: string) {
  return [ws.name, project, ws.git?.branch, ...ws.agents.map((agent) => agent.name)];
}
