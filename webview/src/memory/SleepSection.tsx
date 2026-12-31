import { useState } from "react";
import { ConfirmDialog } from "../workspace/ConfirmDialog";
import {
  JobProgress,
  MemoryFold,
  savedTarget,
  sameTarget,
  targetLabel,
  useMemoryJob,
} from "./jobs";
import type {
  MemoryTarget,
  MemorySleepSettings,
  SleepRunSummary,
  SleepConflictProposal,
} from "../../../shared/memory";
import { Icon } from "../ui/Icon";
import {
  cancelMemoryJob,
  dryRunSleep,
  fetchSleepStatus,
  startSleepRun,
  resolveSleepConflict,
  undoSleepConflictResolution,
  undoSleepRun,
  updateMemorySettings,
} from "./api";
import { ErrorBanner, PanelButton, Metric, humanCategoryLabel } from "./primitives";
import "./SleepSection.css";

function Version({ label, title, content }: { label: string; title: string; content: string }) {
  return (
    <div className="mem-detail-block">
      <span className="mem-muted">{label}</span>
      <strong>{title}</strong>
      <p>{content}</p>
    </div>
  );
}
function Counts({ run }: { run: SleepRunSummary }) {
  if (run.processedClusters !== undefined) {
    const scanned = run.scannedFacts + run.scannedBehaviors;
    return (
      <p className="mem-muted">
        {scanned > 0 && `Scanned ${run.scannedFacts} Facts and ${run.scannedBehaviors} Behaviors. `}
        {run.clustersFound > 0 &&
          `Processed ${run.processedClusters} / ${run.clustersFound} clusters. `}
        No changes applied.
      </p>
    );
  }
  return (
    <div className="mem-sleep-counts">
      <Metric label="Candidate clusters" value={run.clustersFound} />
      <Metric label="Fact updates" value={run.factsSuperseded} />
      <Metric label="Behavior merges" value={run.behaviorCardsCreated} />
      <Metric
        label={run.dryRun ? "Would archive" : "Sources archived"}
        value={run.behaviorCardsArchived}
      />
      <Metric label="Protected conflicts" value={run.conflictsQueued} />
    </div>
  );
}
function Diffs({ run }: { run: SleepRunSummary }) {
  const [page, setPage] = useState(0);
  const candidates = run.candidates ?? [];
  // In previews, protected Behavior changes belong beside the entire source
  // cluster. History without candidate snapshots still lists them separately.
  const proposals = (run.conflictProposals ?? []).filter(
    (p) => !candidates.length || p.kind !== "behavior_merge",
  );
  const groups = candidates.length || run.behaviorMerges.length;
  const total = run.factDiffs.length + groups + proposals.length;
  const current = Math.min(page, total - 1);
  const diff = run.factDiffs[current];
  const index = current - run.factDiffs.length;
  const candidate = candidates[index];
  const proposal = proposals[index - groups];
  const protectedChanges = candidate
    ? (run.conflictProposals ?? []).filter((p) =>
        candidate.sources.some((source) => p.relatedCardIds.includes(source.id)),
      )
    : [];
  const merges = candidate
    ? run.behaviorMerges.filter((m) =>
        candidate.sources.some((source) => m.sourceCardIds.includes(source.id)),
      )
    : run.behaviorMerges.slice(index, index + 1);
  if (!total) return <p className="mem-muted">No changes to compare.</p>;
  return (
    <article className="mem-hit-card">
      <div className="mem-pager">
        <PanelButton disabled={!current} onClick={() => setPage(current - 1)}>
          Previous
        </PanelButton>
        <span className="tnum">
          {current + 1} of {total}
        </span>
        <PanelButton disabled={current + 1 >= total} onClick={() => setPage(current + 1)}>
          Next
        </PanelButton>
      </div>
      {diff ? (
        <>
          <div className="mem-sleep-pair">
            <Version
              label="Superseded"
              title={diff.supersededTitle}
              content={diff.supersededContent}
            />
            <Version label="Active winner" title={diff.winnerTitle} content={diff.winnerContent} />
          </div>
          <span className="mem-muted">
            {[diff.supersededAsOf, diff.winnerAsOf, diff.reason].filter(Boolean).join(" · ")}
          </span>
        </>
      ) : proposal ? (
        <Conflict proposal={proposal} />
      ) : (
        <div className="mem-sleep-pair">
          {candidate && (
            <div className="mem-detail-block">
              <strong>Source cluster · {candidate.avgCosine.toFixed(3)} cosine</strong>
              {candidate.sources.map((card) => (
                <div key={card.id}>
                  <Version
                    label={`${card.id} v${card.version} · ${card.projectScope ?? "Global"}${card.protected ? " · Protected" : ""}${card.alwaysOnCore ? " · Core" : ""}`}
                    title={card.title}
                    content={card.content}
                  />
                  {card.scopeCondition && <p>{card.scopeCondition}</p>}
                </div>
              ))}
            </div>
          )}
          <div className="mem-detail-block">
            {merges.map((merge) => (
              <div key={merge.synthesizedId || merge.sourceCardIds.join(":")}>
                <Version
                  label={`Behavior merge · ${merge.sourceCardIds.join(", ")}`}
                  title={merge.title}
                  content={merge.content}
                />
                {merge.scopeCondition && <p>{merge.scopeCondition}</p>}
              </div>
            ))}
            {protectedChanges.map((change) => (
              <div key={change.id}>
                <Version
                  label="Protected · Requires review"
                  title={change.proposedTitle}
                  content={change.proposedContent}
                />
                {change.proposedScopeCondition && <p>{change.proposedScopeCondition}</p>}
              </div>
            ))}
            {!merges.length && !protectedChanges.length && (
              <p className="mem-muted">No automatic merge proposed.</p>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
function Conflict({ proposal }: { proposal: SleepConflictProposal }) {
  const protectedCards =
    proposal.protectedCards && proposal.protectedCards.length > 0
      ? proposal.protectedCards
      : [
          {
            id: proposal.protectedCardId,
            title: proposal.protectedCardTitle,
            content: proposal.protectedCardContent,
            version: proposal.protectedCardVersion,
          },
        ];
  return (
    <>
      <div className="mem-sleep-pair">
        <div className="mem-detail-block">
          {protectedCards.map((card, idx) => (
            <Version
              key={card.id}
              label={
                protectedCards.length > 1
                  ? `Current (Protected ${idx + 1}/${protectedCards.length})`
                  : "Current (Protected)"
              }
              title={card.title}
              content={card.content}
            />
          ))}
        </div>
        <Version
          label="Proposed"
          title={proposal.proposedTitle}
          content={proposal.proposedContent}
        />
      </div>
      {proposal.proposedScopeCondition && <span>{proposal.proposedScopeCondition}</span>}
      <span className="mem-muted">{proposal.reason}</span>
    </>
  );
}

export function SleepSection({
  ready = true,
  settings: providerSettings,
}: {
  ready?: boolean;
  settings?: MemorySleepSettings;
}) {
  const { status, active, busy, error, perform, command, refresh, previewLocally, cancelPreview } =
    useMemoryJob("sleep", fetchSleepStatus, ready, providerSettings);
  const [preview, setPreview] = useState<SleepRunSummary>();
  const [threshold, setThreshold] = useState<string>();
  const [size, setSize] = useState<string>();
  const [confirmation, setConfirmation] = useState<{
    kind: "draft" | "schedule";
    target: MemoryTarget;
  }>();
  function change(action: () => Promise<unknown>) {
    void perform(async () => {
      await action();
      setPreview(undefined);
      refresh();
    });
  }
  if (!status)
    return (
      <section className="mem-surface mem-sleep-root">
        <span className="mem-sec-title">Background Consolidation (Sleep)</span>
        {error && <ErrorBanner message={error} actionLabel="Retry" onAction={refresh} />}
      </section>
    );
  const { settings, pendingConflicts, resolvedConflicts, history } = status;
  const cadences = [12, 24, 72, 168];
  const expectedTarget = savedTarget(settings.synthesizer);
  const remote = expectedTarget.mode === "openai-compatible";
  const cosineThreshold = Number(threshold ?? settings.behaviorCosineThreshold);
  const maxClusterSize = Number(size ?? settings.maxClusterSize);
  const dirty =
    cosineThreshold !== settings.behaviorCosineThreshold ||
    maxClusterSize !== settings.maxClusterSize;
  const disabled = busy || !!active || !ready;
  const currentPreview =
    preview &&
    preview.settingsId === status.settingsId &&
    (!preview.target || sameTarget(preview.target, expectedTarget))
      ? preview
      : undefined;
  function applyPlan(run: SleepRunSummary) {
    if (!run.planId || !run.dryRun) return null;
    return (
      <PanelButton
        icon="check"
        disabled={disabled || dirty || !!(run.target && !sameTarget(run.target, expectedTarget))}
        onClick={() =>
          command(async () => {
            const result = await startSleepRun({ planId: run.planId, expectedTarget });
            setPreview(undefined);
            return result;
          })
        }
      >
        Apply reviewed plan
      </PanelButton>
    );
  }
  function schedule(enabled: boolean) {
    change(() => updateMemorySettings({ sleep: { enabled } }));
  }

  return (
    <section className="mem-surface mem-sleep-root" aria-label="Sleep Consolidation">
      <div className="mem-sec-head">
        <div className="mem-detail-actions">
          <Icon name="moon" />
          <span className="mem-sec-title">Sleep Consolidation</span>
          <span className="mem-pill">
            {active ? "Running" : settings.enabled ? "Scheduled" : "Idle"}
          </span>
        </div>
      </div>
      <p className="mem-footnote">
        Saved synthesizer: {targetLabel(expectedTarget)}. Change it in Settings.
      </p>
      <div className="mem-detail-actions">
        <label className="mem-check">
          <input
            type="checkbox"
            role="switch"
            checked={settings.enabled}
            disabled={disabled}
            onChange={(e) =>
              e.target.checked && remote
                ? setConfirmation({ kind: "schedule", target: expectedTarget })
                : schedule(e.target.checked)
            }
          />
          Auto schedule
        </label>
        <select
          className="mem-select"
          aria-label="Schedule cadence"
          disabled={disabled}
          value={settings.cadenceHours}
          onChange={(e) =>
            change(() => updateMemorySettings({ sleep: { cadenceHours: Number(e.target.value) } }))
          }
        >
          {[...new Set([...cadences, settings.cadenceHours])].map((h) => (
            <option key={h} value={h}>
              {h}h
            </option>
          ))}
        </select>
        {status.nextScheduledAt != null && (
          <span className="mem-muted">
            Next: {new Date(status.nextScheduledAt).toLocaleString()}
          </span>
        )}
      </div>
      <div className="mem-form-row">
        <label className="mem-field">
          Cosine threshold
          <input
            className="mem-input"
            disabled={disabled}
            type="number"
            min={0.5}
            max={0.99}
            step="any"
            value={threshold ?? settings.behaviorCosineThreshold}
            onChange={(e) => {
              setThreshold(e.target.value);
              setPreview(undefined);
            }}
          />
        </label>
        <label className="mem-field">
          Max cluster size
          <input
            className="mem-input"
            disabled={disabled}
            type="number"
            min={2}
            max={50}
            value={size ?? settings.maxClusterSize}
            onChange={(e) => {
              setSize(e.target.value);
              setPreview(undefined);
            }}
          />
        </label>
        {dirty && (
          <PanelButton
            disabled={
              disabled ||
              cosineThreshold < 0.5 ||
              cosineThreshold > 0.99 ||
              !Number.isInteger(maxClusterSize) ||
              maxClusterSize < 2 ||
              maxClusterSize > 50
            }
            onClick={() =>
              change(async () => {
                await updateMemorySettings({
                  sleep: {
                    ...(cosineThreshold !== settings.behaviorCosineThreshold
                      ? { behaviorCosineThreshold: cosineThreshold }
                      : {}),
                    ...(maxClusterSize !== settings.maxClusterSize ? { maxClusterSize } : {}),
                  },
                });
                setThreshold(undefined);
                setSize(undefined);
              })
            }
          >
            Save limits
          </PanelButton>
        )}
      </div>
      {error && <ErrorBanner message={error} actionLabel="Refresh" onAction={refresh} />}
      <div className="mem-detail-actions">
        {cancelPreview ? (
          <PanelButton icon="stop" onClick={cancelPreview}>
            Cancel preview
          </PanelButton>
        ) : (
          <PanelButton
            icon="eye"
            disabled={disabled || dirty}
            onClick={() => {
              setPreview(undefined);
              previewLocally((signal) => dryRunSleep({ expectedTarget }, signal), setPreview);
            }}
          >
            Local preview
          </PanelButton>
        )}
        {active ? (
          <PanelButton
            disabled={busy}
            icon="stop"
            onClick={() => command(() => cancelMemoryJob(active.id))}
          >
            Cancel
          </PanelButton>
        ) : remote ? (
          <PanelButton
            icon="play"
            disabled={disabled || !currentPreview || dirty}
            onClick={() => setConfirmation({ kind: "draft", target: expectedTarget })}
          >
            Generate paid draft
          </PanelButton>
        ) : (
          !currentPreview && (
            <PanelButton
              disabled={disabled || dirty}
              icon="play"
              onClick={() => command(() => startSleepRun({ expectedTarget }))}
            >
              Run now
            </PanelButton>
          )
        )}
      </div>
      <p className="mem-footnote">
        Local preview makes no API calls or library changes. Applying a plan archives the reviewed
        sources without another paid call.
      </p>
      {confirmation && (
        <ConfirmDialog
          danger
          disabledReason={
            disabled ||
            !sameTarget(confirmation.target, expectedTarget) ||
            (confirmation.kind === "draft" && (!currentPreview || dirty))
              ? "Status changed. Cancel and check the saved synthesizer again."
              : undefined
          }
          title={
            confirmation.kind === "draft"
              ? "Generate a paid draft?"
              : "Enable scheduled consolidation?"
          }
          body={`Send Behavior cards to ${targetLabel(confirmation.target)}. ${confirmation.kind === "draft" ? `${currentPreview?.clustersFound ?? 0} candidate clusters in the preview. Calls and retries may incur charges. No cards are archived until you apply.` : `Runs every ${settings.cadenceHours} hours may incur charges and automatically archive sources.`}`}
          confirmLabel={confirmation.kind === "draft" ? "Generate draft" : "Enable schedule"}
          onClose={() => setConfirmation(undefined)}
          onConfirm={() => {
            if (confirmation.kind === "schedule") schedule(true);
            else {
              setPreview(undefined);
              command(() =>
                startSleepRun({ reviewOnly: true, expectedTarget: confirmation.target }),
              );
            }
          }}
        />
      )}
      {active && <JobProgress job={active} />}
      {currentPreview && (
        <article className="mem-job-banner">
          <div className="mem-job-head">
            <strong>Local preview</strong>
            <span className="mem-pill">Zero writes</span>
          </div>
          <span className="mem-muted">
            Scanned {currentPreview.scannedFacts} Facts and {currentPreview.scannedBehaviors}{" "}
            Behaviors.
          </span>
          <Counts run={currentPreview} />
          {currentPreview.error && <ErrorBanner message={currentPreview.error} />}
          {applyPlan(currentPreview)}
          <MemoryFold label="Compare sources and changes">
            <Diffs run={currentPreview} />
          </MemoryFold>
        </article>
      )}
      {pendingConflicts.length > 0 && (
        <>
          <div className="mem-detail-actions">
            <Icon name="alert" />
            <strong>Protected-card conflicts</strong>
          </div>
          {pendingConflicts.map((p) => (
            <article key={p.id} className="mem-job-banner mem-sleep-conflict">
              <Conflict proposal={p} />
              <div className="mem-detail-actions">
                {(
                  [
                    ["accept", "Accept"],
                    ["keep_both", "Keep both"],
                    ["reject", "Reject"],
                  ] as const
                ).map(([action, label]) => (
                  <PanelButton
                    key={action}
                    disabled={busy}
                    onClick={() => change(() => resolveSleepConflict(p.id, action))}
                  >
                    {label}
                  </PanelButton>
                ))}
              </div>
            </article>
          ))}
        </>
      )}
      {resolvedConflicts.length > 0 && (
        <MemoryFold label="Recently resolved">
          {resolvedConflicts.map((p) => (
            <article key={p.id} className="mem-job-banner">
              <Conflict proposal={p} />
              <div className="mem-job-head">
                {humanCategoryLabel(p.status)}
                {p.canUndoResolution && (
                  <PanelButton
                    disabled={busy}
                    onClick={() => change(() => undoSleepConflictResolution(p.id))}
                  >
                    <Icon name="undo" />
                    <span>Undo</span>
                  </PanelButton>
                )}
              </div>
            </article>
          ))}
        </MemoryFold>
      )}
      {history.length > 0 && (
        <>
          <div className="mem-detail-actions">
            <Icon name="clock" />
            <strong>Run history</strong>
          </div>
          {history.map((run) => (
            <article key={run.jobId} className="mem-job-banner">
              <div className="mem-job-head">
                <strong>{run.undoneAt != null ? "Undone" : humanCategoryLabel(run.status)}</strong>
                <span className="mem-muted">{new Date(run.startedAt).toLocaleString()}</span>
                {run.canUndo && (
                  <PanelButton
                    disabled={busy}
                    onClick={() => change(() => undoSleepRun(run.jobId))}
                  >
                    <Icon name="undo" />
                    <span>Undo</span>
                  </PanelButton>
                )}
              </div>
              {run.dryRun && <strong>Review draft · not applied</strong>}
              {run.target && <span className="mem-muted">{targetLabel(run.target)}</span>}
              <Counts run={run} />
              {applyPlan(run)}
              {run.error && <ErrorBanner message={run.error} />}
              {(run.factDiffs.length > 0 ||
                run.behaviorMerges.length > 0 ||
                !!run.candidates?.length ||
                !!run.conflictProposals?.length) && (
                <MemoryFold
                  label={
                    run.dryRun ? "Compare sources and changes" : "Fact diffs and behavior merges"
                  }
                >
                  <Diffs run={run} />
                </MemoryFold>
              )}
            </article>
          ))}
        </>
      )}
    </section>
  );
}
