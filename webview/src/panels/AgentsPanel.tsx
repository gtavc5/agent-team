import { Fragment, memo, useId, useRef, useState } from "react";
import type { AgentInfo, CodexAuthState, ModelOption, Project, Workspace } from "../domain/client";
import { AgentAvatar } from "../workspace/avatar";
import { ConfirmDialog } from "../workspace/dialogs";
import {
  CODEX_SETUP_VALUE,
  isCodexSetup,
  modelLabels,
  needsCodexSetup,
  shortModel,
  usableModels,
} from "../workspace/models";
import { EffortSelect, effortOf, selectableLevels } from "../workspace/EffortSelect";
import { agentNameColor, agentState, stateLabel } from "../workspace/agents";
import { formatRelative, formatRunTime, formatTokens, formatTokensPerSecond } from "../ui/format";
import { usePanelT, type PanelMessageKey } from "../ui/i18n/panels";
import { DEFAULT_BRANCH, sessionName, sessionState, sessionWork } from "./scope";
import {
  AgentTasks,
  hasWork,
  outstandingBackgroundTasks,
  workCount,
  type TaskActions,
} from "./SessionTasks";
import { Icon } from "../ui/Icon";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { InlineMd } from "../chat/markdown";
import { RoleTag } from "../workspace/RoleTag";
import { ReportSwitch } from "../workspace/ReportSwitch";

export interface AgentsPanelActions extends TaskActions {
  onOpen: (workspaceId: string) => void;
  onStop: (workspaceId: string) => void;
  onArchive: (workspaceId: string) => void;
  onRestore: (workspaceId: string) => void;
  onSetReporting: (workspaceId: string, reports: boolean) => void;
  onAddAgent: (workspaceId: string) => void;
  onClearContext: (workspaceId: string, agentId: string) => void;
  onRemoveAgent: (workspaceId: string, agentId: string) => void;
  onSetModel: (workspaceId: string, agentId: string, model: string) => void;
  onSetEffort: (workspaceId: string, agentId: string, effort: string) => void;
}

const STATE_LABEL_KEY: Record<"working" | "waiting" | "idle" | "archived", PanelMessageKey> = {
  working: "stateWorking",
  waiting: "stateWaitingFull",
  idle: "stateIdle",
  archived: "stateArchived",
};

// The sessions in scope with what their agents are doing. In a project's
// overview (from its lead) every session is a card of two lines, unfolded
// for the rest: where it works, its objectives, each agent's model and
// context, its background work. A single session's card comes unfolded.
// Opening, stopping and archiving sessions, adding, clearing or removing
// agents, and stopping background work happen here.
export const AgentsPanel = memo(function AgentsPanel({
  sessions,
  project,
  activeWsId,
  connected,
  models,
  codexAuth,
  onOpenCodexSetup,
  actions,
  overview = false,
}: {
  sessions: Workspace[];
  project: Project | undefined;
  activeWsId: string | null;
  connected: boolean;
  models: ModelOption[];
  codexAuth?: CodexAuthState | null;
  onOpenCodexSetup?: () => void;
  actions: AgentsPanelActions;
  overview?: boolean;
}) {
  const t = usePanelT();
  const single = !overview && sessions.length === 1;
  // Keyed by the view too: a card folded in the overview comes unfolded
  // when its own session is the one open.
  const card = (w: Workspace, flat = false) => (
    <SessionCard
      key={`${overview ? "overview" : "own"}:${w.id}`}
      session={w}
      project={project}
      active={w.id === activeWsId}
      connected={connected}
      models={models}
      codexAuth={codexAuth}
      onOpenCodexSetup={onOpenCodexSetup}
      actions={actions}
      defaultOpen={!overview || flat}
      flat={flat}
    />
  );
  if (single) return <div className="agents-panel">{card(sessions[0], true)}</div>;
  const live = sessions.filter((w) => w.archivedAt == null);
  const archived = sessions.filter((w) => w.archivedAt != null);
  return (
    <div className="agents-panel">
      {live.map((w) => card(w))}
      {archived.length > 0 && (
        <details className="ap-archived">
          <summary>{t("archivedCount", { count: archived.length })}</summary>
          {archived.map((w) => card(w))}
        </details>
      )}
    </div>
  );
});

function SessionCard({
  session: w,
  project,
  active,
  connected,
  models,
  codexAuth,
  onOpenCodexSetup,
  actions,
  defaultOpen,
  flat = false,
}: {
  session: Workspace;
  project: Project | undefined;
  active: boolean;
  connected: boolean;
  models: ModelOption[];
  codexAuth?: CodexAuthState | null;
  onOpenCodexSetup?: () => void;
  actions: AgentsPanelActions;
  defaultOpen: boolean;
  flat?: boolean;
}) {
  const t = usePanelT();
  const [open, setOpen] = useState(defaultOpen);
  const shownOpen = flat || open;
  const state = sessionState(w);
  const readOnly = project?.status === "sealed";
  // The flat panel already names the session in its subtitle.
  const repeated = (text: string) => flat && (w.name === text || w.name.endsWith(` · ${text}`));
  const work = project
    ? sessionWork(w.id, project.objectives).filter(
        ({ objective, task }) => !repeated(objective.title) || (task && !repeated(task.text)),
      )
    : [];
  // Stop ends a running turn; background work has its own stops.
  const busy = state === "working" || state === "waiting";
  const canStop =
    state === "working" ||
    (connected && state !== "archived" && w.agents.some((a) => a.networkWaiting || a.retryPending));
  const awaitsUser = Boolean(w.awaitsUser && state === "idle");
  const awaitsPrompt = awaitsUser ? w.awaitsUserPrompt?.trim() || undefined : undefined;
  const name = sessionName(w, project);
  const tasks = workCount([w]);
  // Where it works, when that is not the project's own checkout.
  const branch = w.git?.branch;
  const elsewhere =
    !!project && (w.cwd !== project.root || (!!branch && !DEFAULT_BRANCH.test(branch)));
  const hasRoleTag =
    (w.projectLink?.role === "lead" && !/\blead\b/i.test(name)) || !!w.projectLink?.isolated;
  const awaits = Boolean(w.awaitsUser && state === "idle");
  const showWhere = flat
    ? Boolean(branch || w.cwd || hasRoleTag || awaits || state === "archived")
    : elsewhere;
  const stop = readOnly ? null : (
    <button
      className="panel-btn danger ap-icon-action"
      aria-label={t("stop")}
      title={t("stopSessionTitle", { name })}
      onClick={() => actions.onStop(w.id)}
    >
      <Icon name="stop" />
    </button>
  );
  return (
    <section
      className={`ap-session ss-${state}${flat ? " ap-session-flat" : ""}${active ? " active" : ""}${shownOpen ? " open" : ""}`}
      aria-label={w.name}
    >
      {!flat && (
        <header className="ap-session-head">
          <button
            className="ap-toggle"
            aria-expanded={open}
            aria-label={open ? t("foldSessionLabel", { name }) : t("unfoldSessionLabel", { name })}
            onClick={() => setOpen(!open)}
          >
            <Icon name="chevron" />
          </button>
          <span className={`ap-dot ss-${state}`} title={t(STATE_LABEL_KEY[state])} />
          <button
            className="ap-session-name"
            title={t("openThisSessionTitle")}
            onClick={() => actions.onOpen(w.id)}
          >
            <RoleTag link={w.projectLink} name={name} />
            <span className="clip" title={w.name}>
              {name}
            </span>
            {awaitsUser && (
              <span
                className="awaits-tag"
                title={
                  awaitsPrompt
                    ? t("yourTurnWithPrompt", { prompt: awaitsPrompt })
                    : t("waitingForReplyTitle")
                }
              >
                {t("yourTurnTag")}
              </span>
            )}
          </button>
          <span className="ap-when">{formatRelative(w.lastMessageAt ?? w.createdAt)}</span>
        </header>
      )}
      {!shownOpen && (
        <div className="ap-brief">
          {w.agents.map((a) => (
            <span key={a.id} className="ap-brief-agent">
              <AgentAvatar agent={a} size={16} />
              <span className="clip" style={{ color: agentNameColor(a.color) }}>
                {a.name}
              </span>
              <span className={`ap-brief-meta as-${agentState(a)}`}>{brief(a, connected, t)}</span>
            </span>
          ))}
          {tasks > 0 && <span className="ap-brief-tasks">{tasksTag(w, t)}</span>}
          {canStop && <span className="ap-actions">{canStop && stop}</span>}
        </div>
      )}
      {awaitsPrompt && (
        <button
          type="button"
          className="ap-awaits-prompt"
          title={awaitsPrompt}
          onClick={() => actions.onOpen(w.id)}
        >
          {awaitsPrompt}
        </button>
      )}
      {shownOpen && (
        <>
          {(showWhere || work.length > 0) && (
            <div className="ap-info">
              {showWhere && (
                <div className="ap-where" title={w.cwd}>
                  {flat && <RoleTag link={w.projectLink} name={name} />}
                  {flat && awaits && (
                    <span className="awaits-tag" title={t("waitingForReplyTitle")}>
                      {t("yourTurnTag")}
                    </span>
                  )}
                  {flat && state === "archived" && (
                    <span className="sealed-badge sealed-badge-pill">{t("archivedBadge")}</span>
                  )}
                  {branch && <span className="ap-branch">{branch}</span>}
                  {w.git && w.git.dirty > 0 && (
                    <span className="ap-dirty">{t("gitDirtyCount", { count: w.git.dirty })}</span>
                  )}
                  {w.cwd && <span className="ap-cwd">{shortPath(w.cwd)}</span>}
                </div>
              )}
              {work.map(({ objective, task }) => (
                <div key={objective.id} className="ap-work" title={objective.goal}>
                  {!repeated(objective.title) && (
                    <span className="ap-work-title">
                      <InlineMd>{objective.title}</InlineMd>
                    </span>
                  )}
                  {task && !repeated(task.text) && (
                    <span className="ap-task">
                      <InlineMd>{task.text}</InlineMd>
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="ap-agents">
            {w.agents.length === 0 && <div className="ap-none">{t("noAgents")}</div>}
            {w.agents.map((a) => (
              <Fragment key={a.id}>
                <AgentRow
                  agent={a}
                  connected={connected}
                  archived={state === "archived"}
                  readOnly={readOnly}
                  models={models}
                  codexAuth={codexAuth}
                  onOpenCodexSetup={onOpenCodexSetup}
                  onClear={() => actions.onClearContext(w.id, a.id)}
                  onRemove={() => actions.onRemoveAgent(w.id, a.id)}
                  onModel={(model) => actions.onSetModel(w.id, a.id, model)}
                  onEffort={(effort) => actions.onSetEffort(w.id, a.id, effort)}
                />
                {!readOnly && state !== "archived" && hasWork(a) && (
                  <AgentTasks session={w} agent={a} actions={actions} />
                )}
              </Fragment>
            ))}
          </div>
          <footer className="ap-session-foot">
            {readOnly ? (
              <span className="ap-readonly sealed-badge">{t("sealedReadOnly")}</span>
            ) : (
              <>
                {state !== "archived" && (
                  <button className="panel-btn ap-add" onClick={() => actions.onAddAgent(w.id)}>
                    {t("addAgent")}
                  </button>
                )}
                <span className="ap-actions">
                  {tasks > 0 && (
                    <button
                      className="panel-btn danger"
                      title={t("stopEverythingTitle")}
                      onClick={() => actions.onStopAll(w.id)}
                    >
                      {t("stopEverything")}
                    </button>
                  )}
                  <ReportSwitch
                    link={w.projectLink}
                    className="panel-btn"
                    onSet={(reports) => actions.onSetReporting(w.id, reports)}
                  />
                  {state === "archived" ? (
                    <button className="panel-btn" onClick={() => actions.onRestore(w.id)}>
                      {t("restore")}
                    </button>
                  ) : canStop ? (
                    stop
                  ) : (
                    !busy &&
                    w.projectLink?.role !== "lead" && (
                      <button
                        className="panel-btn ap-icon-action"
                        title={t("archiveSessionTitle", { name })}
                        aria-label={t("archive")}
                        onClick={() => actions.onArchive(w.id)}
                      >
                        <Icon name="archive" />
                      </button>
                    )
                  )}
                </span>
              </>
            )}
          </footer>
        </>
      )}
    </section>
  );
}

// An agent in a folded card: what it is doing, or how full its context is.
function brief(a: AgentInfo, connected: boolean, t: ReturnType<typeof usePanelT>): string {
  if (agentState(a) !== "idle") return stateLabel(a, connected);
  return a.context ? formatTokens(a.context.tokens) : a.context === null ? t("contextUnknown") : "";
}

// A folded card's background work: how much runs.
function tasksTag(w: Workspace, t: ReturnType<typeof usePanelT>): string {
  const running = w.agents.reduce((n, a) => n + outstandingBackgroundTasks(a).length, 0);
  return running > 0 ? t("inBackgroundCount", { count: running }) : "";
}

function AgentActions({
  name,
  choose,
}: {
  name: string;
  choose: (action: "clear" | "remove") => void;
}) {
  const t = usePanelT();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  function confirm(action: "clear" | "remove") {
    list.current?.hidePopover();
    // The trigger stays visible throughout confirmation and receives focus on dismissal.
    trigger.current?.focus({ preventScroll: true });
    choose(action);
  }
  return (
    <div
      className="ap-agent-actions"
      onKeyDown={(event) => {
        // Let native Escape dismiss the popover without also closing the panel.
        if (event.key === "Escape" && list.current?.matches(":popover-open"))
          event.stopPropagation();
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          list.current?.hidePopover();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="ap-more"
        popoverTarget={id}
        aria-label={t("agentActionsLabel", { name })}
        title={t("agentActionsLabel", { name })}
      >
        <Icon name="pending" />
      </button>
      <div
        id={id}
        ref={list}
        popover="auto"
        className="ap-action-list"
        role="group"
        aria-label={t("agentActionsLabel", { name })}
        onToggle={(event) => {
          if (event.newState === "open")
            list.current?.querySelector("button")?.focus({ preventScroll: true });
        }}
      >
        <button
          type="button"
          aria-label={t("clearAgentContextLabel", { name })}
          onClick={() => confirm("clear")}
        >
          <Icon name="clear" /> {t("clearContext")}
        </button>
        <button
          type="button"
          aria-label={t("removeAgentLabel", { name })}
          onClick={() => confirm("remove")}
        >
          <Icon name="close" /> {t("removeAgent")}
        </button>
      </div>
    </div>
  );
}

function AgentRow({
  agent: a,
  connected,
  archived,
  readOnly = false,
  models,
  codexAuth,
  onOpenCodexSetup,
  onClear,
  onRemove,
  onModel,
  onEffort,
}: {
  agent: AgentInfo;
  connected: boolean;
  archived: boolean;
  readOnly?: boolean;
  models: ModelOption[];
  codexAuth?: CodexAuthState | null;
  onOpenCodexSetup?: () => void;
  onClear: () => void;
  onRemove: () => void;
  onModel: (model: string) => void;
  onEffort: (effort: string) => void;
}) {
  const t = usePanelT();
  const state = agentState(a);
  const ctx = a.context;
  const pct = contextPercent(ctx);
  const usage = ctx
    ? t(ctx.estimated ? "contextEstimateTitle" : "contextTokensTitle", {
        used: ctx.tokens.toLocaleString(),
        total: ctx.window.toLocaleString(),
      })
    : undefined;
  const speed = a.outputSpeed && a.outputSpeed.tps > 0 ? a.outputSpeed : null;
  const speedTps = speed ? formatTokensPerSecond(speed.tps) : null;
  const speedTitle =
    speed && speedTps
      ? t(speed.ttftMs !== undefined ? "outputSpeedTitleWithTtft" : "outputSpeedTitle", {
          tps: speedTps,
          tokens: speed.outputTokens.toLocaleString(),
          duration: formatRunTime(speed.decodeMs),
          ...(speed.ttftMs !== undefined ? { ttft: formatRunTime(speed.ttftMs) } : {}),
          basis: t(speed.basis === "decode" ? "outputSpeedBasisDecode" : "outputSpeedBasisModel"),
        })
      : undefined;
  const bg = outstandingBackgroundTasks(a);
  const { backend, allowOtherBackend, ids } = switchable(a, models, codexAuth);
  const modelOptions = modelLabels(ids);
  const showCodexSetup =
    !archived &&
    !readOnly &&
    connected &&
    needsCodexSetup(codexAuth) &&
    (allowOtherBackend || backend === "codex");
  const hasModelSelect =
    !archived &&
    !readOnly &&
    connected &&
    (modelOptions.length >= 2 || (showCodexSetup && modelOptions.length >= 1));
  const effortLevels =
    !archived && !readOnly && connected && selectableLevels(a.effortLevels) ? a.effortLevels : null;
  const working = !archived && state === "working" && (!a.activity || a.activity === "working");
  const detail = archived
    ? t("stateArchived")
    : working || (state === "idle" && connected)
      ? null
      : stateLabel(a, connected);
  const [confirmation, setConfirmation] = useState<"clear" | "remove" | null>(null);

  return (
    <>
      <div className={`ap-agent as-${state}`}>
        <AgentAvatar agent={a} size={22} />
        <div className="ap-agent-main">
          <div className="ap-agent-top">
            <div className="ap-identity">
              <span
                className="clip ap-agent-name"
                title={a.name}
                style={{ color: agentNameColor(a.color) }}
              >
                {a.name}
              </span>
              {working && (
                <span className="ap-working" title={t("stateWorking")}>
                  {t("stateWorking")}
                </span>
              )}
              {ctx === null && <span className="ap-context">{t("contextUnknown")}</span>}
              {usage && ctx && pct !== null && (
                <span
                  className="ap-context tnum"
                  role="meter"
                  aria-label={t("agentContextLabel", { name: a.name })}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                  aria-valuetext={usage}
                  title={usage}
                >
                  <ContextRing percent={pct} />
                  {pct}% / {formatTokens(ctx.window)}
                </span>
              )}
              {speed && speedTps && (
                <span className="ap-speed" title={speedTitle}>
                  {t("outputSpeed", { tps: speedTps })}
                </span>
              )}
              {!archived && !readOnly && <AgentActions name={a.name} choose={setConfirmation} />}
            </div>
            <span className="ap-meta">
              {hasModelSelect ? (
                <span className="ap-choice">
                  <select
                    className="ap-model"
                    aria-label={t("agentModelLabel", { name: a.name })}
                    title={`${a.model} · ${t("switchModelTitle")}`}
                    value={a.model}
                    onChange={(e) => {
                      if (isCodexSetup(e.target.value)) {
                        onOpenCodexSetup?.();
                        return;
                      }
                      onModel(e.target.value);
                    }}
                  >
                    {modelOptions.map(({ id, label }) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                    {showCodexSetup && (
                      <option value={CODEX_SETUP_VALUE} className="codex-unauth-option">
                        {t("codexNotSignedIn")}
                      </option>
                    )}
                  </select>
                  <Icon name="chevron" />
                </span>
              ) : (
                <span className="clip ap-meta-model" title={a.model}>
                  {shortModel(a.model)}
                </span>
              )}
              {effortLevels ? (
                <span className="ap-choice">
                  <EffortSelect
                    className="ap-model ap-effort"
                    levels={effortLevels}
                    fallback={effortOf(models, a.model).fallback}
                    value={a.effort ?? ""}
                    onChange={(level) => level && onEffort(level)}
                    label={t("agentReasoningEffortLabel", { name: a.name })}
                  />
                  <Icon name="chevron" />
                </span>
              ) : (
                a.effort && <span className="ap-meta-effort">{a.effort}</span>
              )}
              {a.fast && (
                <span className="ap-meta-fast" title={t("fastModeTitle")}>
                  ⚡
                </span>
              )}
            </span>
          </div>
          {(detail || bg.length > 0) && (
            <div className="ap-agent-state">
              <div className="ap-agent-state">
                {detail}
                {bg.length > 0 &&
                  state !== "waiting" &&
                  `${detail ? t("listSeparator") : ""}${t("inBackgroundCount", { count: bg.length })}`}
              </div>
            </div>
          )}
          {a.goal && (
            <div className="ap-goal" title={a.goal}>
              🎯 {a.goal}
            </div>
          )}
          {a.handoff && (
            <div className="ap-handoff-chip" title={t("handoffSeedTitle")}>
              {t(a.handoff.turnCount === 1 ? "handoffSeed" : "handoffSeedMany", {
                count: a.handoff.turnCount,
              })}
            </div>
          )}
        </div>
      </div>
      {!archived && !readOnly && confirmation && (
        <ConfirmDialog
          telemetryAction={
            confirmation === "clear" ? "confirm.clear_context" : "confirm.remove_agent"
          }
          title={
            confirmation === "clear"
              ? t("clearAgentContextTitle", { name: a.name })
              : t("removeAgentTitle", { name: a.name })
          }
          body={confirmation === "clear" ? t("clearAgentContextBody") : t("removeAgentBody")}
          confirmLabel={confirmation === "clear" ? t("clearContext") : t("removeAgent")}
          danger
          onConfirm={confirmation === "clear" ? onClear : onRemove}
          onClose={() => setConfirmation(null)}
        />
      )}
    </>
  );
}

// A conversation stays on its backend. The current model is always selectable.
function switchable(
  a: AgentInfo,
  models: ModelOption[],
  codexAuth?: CodexAuthState | null,
): { backend: "pi" | "codex"; allowOtherBackend: boolean; ids: string[] } {
  const backend =
    models.find((m) => m.id === a.model)?.backend ?? (a.model.startsWith("gpt-") ? "codex" : "pi");
  const allowOtherBackend = !!(a.canSwitchBackend && !a.busy && agentState(a) === "idle");
  const usable = usableModels(models, codexAuth);
  const ids = usable.filter((m) => allowOtherBackend || m.backend === backend).map((m) => m.id);
  return {
    backend,
    allowOtherBackend,
    ids: ids.includes(a.model) ? ids : [a.model, ...ids],
  };
}

// The last two folders of a path: enough to tell worktrees apart.
function shortPath(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : p;
}
