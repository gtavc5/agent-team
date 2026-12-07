import { useEffect, useState } from "react";
import type { SessionStatsPage, StatsStep, StatsTurn } from "../../../shared/session-stats";
import { formatFullDateTime, formatRunTime } from "../ui/format";
import { usePanelT, type PanelMessageKey } from "../ui/i18n/panels";
import type { Workspace } from "../domain/client";
import { telemetryTarget } from "../ui/telemetryEvents";

const PAGE_SIZE = 20;
const turnKey = (turn: StatsTurn) => turn.key ?? turn.turnId;
const stepLabelKey: Record<StatsStep["kind"], PanelMessageKey> = {
  model: "statsStepModel",
  user: "statsStepUser",
  tool: "statsStepTool",
  compaction: "statsStepCompaction",
};

function duration(start?: number, end?: number): string | undefined {
  if (start === undefined || end === undefined || !Number.isFinite(end - start) || end < start)
    return undefined;
  return formatRunTime(end - start);
}

function StatField({ label, value }: { label: string; value?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value ?? "—"}</dd>
    </div>
  );
}

function SessionStatsStepInspector({ step, ordinal }: { step: StatsStep; ordinal: number }) {
  const tr = usePanelT();
  const { kind, promptDelta } = step;
  return (
    <details className="session-stats-step">
      <summary {...telemetryTarget("stats.step_toggle")}>
        {ordinal}. {tr(stepLabelKey[kind])}
      </summary>
      <dl className="session-stats-fields">
        <StatField label={tr("statsStepId")} value={step.stepId} />
        {(kind === "user" || step.trigger !== undefined) && (
          <StatField label={tr("statsTrigger")} value={step.trigger} />
        )}
        {kind === "model" && (
          <>
            <StatField label={tr("statsStepModel")} value={step.model} />
            <StatField label={tr("statsInferenceId")} value={step.inferenceId} />
            <StatField
              label={tr("statsPromptTokens")}
              value={step.promptTokens?.toLocaleString()}
            />
            <StatField
              label={tr("statsPromptDelta")}
              value={
                promptDelta === undefined
                  ? undefined
                  : `${promptDelta > 0 ? "+" : ""}${promptDelta.toLocaleString()}`
              }
            />
            <StatField
              label={tr("statsTimeToFirstDelta")}
              value={duration(step.stepStart, step.firstDelta)}
            />
            <StatField
              label={tr("statsStepDuration")}
              value={duration(step.stepStart, step.stepEnd)}
            />
          </>
        )}
        {(kind === "model" || step.boundary !== undefined) && (
          <StatField label={tr("statsBoundary")} value={step.boundary} />
        )}
        {kind === "tool" && (
          <>
            <StatField label={tr("statsToolCallId")} value={step.toolCallId} />
            <StatField
              label={tr("statsToolDuration")}
              value={duration(step.toolStart, step.toolResult)}
            />
          </>
        )}
        {(kind === "compaction" || step.compaction !== undefined) && (
          <StatField
            label={tr("statsCompactedAt")}
            value={step.compaction === undefined ? undefined : formatFullDateTime(step.compaction)}
          />
        )}
      </dl>
    </details>
  );
}

export function SessionStats({
  workspaceId,
  connected,
  agents,
}: {
  workspaceId: string;
  connected: boolean;
  agents: Workspace["agents"];
}) {
  const [previous, setPrevious] = useState({ connected, agents, generation: 0 });
  if (previous.connected !== connected || previous.agents !== agents) {
    const settled = previous.agents.some(
      (agent) => agent.busy && agents.some((current) => current.id === agent.id && !current.busy),
    );
    // New turns can move the offset of every page; restart at the newest page.
    const refresh = connected && (!previous.connected || settled);
    setPrevious({ connected, agents, generation: previous.generation + (refresh ? 1 : 0) });
  }
  return <SessionStatsPages key={previous.generation} workspaceId={workspaceId} />;
}

function SessionStatsPages({ workspaceId }: { workspaceId: string }) {
  const tr = usePanelT();
  const [request, setRequest] = useState({ offset: 0 });
  const [result, setResult] = useState<{
    turns: StatsTurn[];
    total: number;
    nextOffset: number;
    status: "loading" | "ready" | "error";
  }>({ turns: [], total: 0, nextOffset: 0, status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    fetch(
      `api/workspaces/${encodeURIComponent(workspaceId)}/stats?offset=${request.offset}&limit=${PAGE_SIZE}`,
      {
        signal: controller.signal,
      },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const page = (await response.json()) as SessionStatsPage;
        if (controller.signal.aborted) return;
        setResult((previous) => {
          // Deduplicate by turn key in case a concurrent turn pushed an already-loaded item into `offset`.
          const seen = new Set(previous.turns.map(turnKey));
          const older = page.turns.filter((turn) => {
            const key = turnKey(turn);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
          return {
            turns: [...previous.turns, ...older],
            total: page.total,
            nextOffset: page.turns.length ? page.offset + page.turns.length : page.total,
            status: "ready",
          };
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult((previous) => ({ ...previous, status: "error" }));
      });
    return () => controller.abort();
  }, [request, workspaceId]);

  function load(offset: number) {
    setResult((previous) => ({ ...previous, status: "loading" }));
    setRequest({ offset });
  }

  const { turns, total, nextOffset, status } = result;
  return (
    <div className="session-stats">
      <p>
        <strong>{tr("statsObservedTimingTitle")}</strong> {tr("statsObservedTimingBody")}
      </p>
      {turns.length > 0 && (
        <>
          <p role="status">{tr("statsTurnsOf", { shown: turns.length, total })}</p>
          {turns.map((turn, index) => (
            <details key={turnKey(turn)} className="session-stats-turn">
              <summary {...telemetryTarget("stats.turn_toggle")}>
                {tr("statsTurn", { n: total - index })}: {turn.trigger} ({turn.steps.length}{" "}
                {turn.steps.length === 1 ? tr("statsStep") : tr("statsSteps")})
              </summary>
              <dl className="session-stats-fields session-stats-turn-id">
                <StatField label={tr("statsTurnId")} value={turn.turnId} />
                {turn.source !== undefined && (
                  <StatField label={tr("statsSource")} value={turn.source} />
                )}
                {turn.sessionId !== undefined && (
                  <StatField label={tr("statsSessionId")} value={turn.sessionId} />
                )}
              </dl>
              {turn.steps.length ? (
                <ol className="session-stats-steps" role="list">
                  {turn.steps.map((step, index) => (
                    <li key={step.stepId}>
                      <SessionStatsStepInspector step={step} ordinal={index + 1} />
                    </li>
                  ))}
                </ol>
              ) : (
                <p>{tr("statsNoSteps")}</p>
              )}
            </details>
          ))}
        </>
      )}
      {status === "loading" && <p role="status">{tr("statsLoading")}</p>}
      {status === "error" && (
        <>
          <p role="alert">{tr("statsLoadFailed")}</p>
          <button className="panel-btn" onClick={() => load(request.offset)}>
            {tr("retry")}
          </button>
        </>
      )}
      {status === "ready" && turns.length === 0 && <p>{tr("statsNoRecords")}</p>}
      {status !== "error" && nextOffset < total && (
        <button
          className="panel-btn"
          disabled={status === "loading"}
          {...telemetryTarget("stats.load_more")}
          onClick={() => load(nextOffset)}
        >
          {tr("statsLoadOlder")}
        </button>
      )}
    </div>
  );
}
