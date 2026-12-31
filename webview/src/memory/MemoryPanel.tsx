import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  EmbedderRuntimeStatus,
  MemoryJobSummary,
  MemoryStats,
  SessionTokenSummaryResponse,
} from "../../../shared/memory";
import type { AgentInfo } from "../domain/client";
import { useServerClient } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import {
  fetchMemoryJobs,
  fetchMemorySettings,
  fetchMemoryStats,
  fetchSessionTokenSummary,
} from "./api";
import { CardsTab } from "./CardsTab";
import { ImportTab } from "./ImportTab";
import { BrowserNote, ErrorBanner } from "./primitives";
import { SandboxTab } from "./SandboxTab";
import { SessionMemorySection } from "./SessionMemorySection";
import { SessionTokenSection } from "./SessionTokenSection";
import { SettingsTab } from "./SettingsTab";
import "./MemoryPanel.css";

export interface MemoryPanelProps {
  workspaceId: string;
  connected: boolean;
  agents: readonly AgentInfo[];
  maximized: boolean;
  refreshToken: number;
  initialAgentId?: string | null;
  onLoadingChange: (loading: boolean) => void;
}

const tabs = (
  [
    { value: "cards", label: "Cards", icon: "board" },
    { value: "import", label: "Import", icon: "upload" },
    { value: "sandbox", label: "Sandbox", icon: "search" },
    { value: "settings", label: "Settings", icon: "sliders" },
  ] as const
).map(({ value, label, icon }) => ({
  value,
  title: label,
  label: (
    <>
      <Icon name={icon} />
      <span>{label}</span>
    </>
  ),
}));

function isTerminal(job: MemoryJobSummary): boolean {
  return job.status === "completed" || job.status === "failed" || job.status === "cancelled";
}

export function reconcileActiveJob(
  current: MemoryJobSummary | null,
  incoming: MemoryJobSummary | null,
  source: "event" | "start" | "poll" = "event",
): MemoryJobSummary | null {
  if (!incoming) return current;
  if (!current) return incoming;
  if (current.id === incoming.id) {
    if (incoming.status === "running") {
      if (isTerminal(current)) return current;
      if (current.status === "running" && incoming.processed < current.processed) return current;
    }
    return incoming;
  }

  // A superseded job can finish after its replacement starts, even in the same millisecond.
  if (current.status === "running") {
    if (isTerminal(incoming) && incoming.startedAt <= current.startedAt) return current;
    if (incoming.status === "running" && incoming.startedAt < current.startedAt) return current;
  }
  if (source === "start" && isTerminal(current) && current.startedAt > incoming.startedAt)
    return current;
  return incoming;
}

export function reconcileJobsSnapshot(
  current: MemoryJobSummary | null,
  jobs: readonly MemoryJobSummary[],
): MemoryJobSummary | null {
  let running: MemoryJobSummary | null = null;
  for (const job of jobs) {
    if (job.status === "running" && (!running || job.startedAt > running.startedAt)) {
      running = job;
    }
  }
  if (running) return reconcileActiveJob(current, running, "poll");
  if (!current) return null;
  const matched = jobs.find((job) => job.id === current.id);
  if (matched) return reconcileActiveJob(current, matched, "poll");
  return current.status === "running" ? null : current;
}

export function MemoryPanel({
  workspaceId,
  connected,
  agents,
  refreshToken,
  initialAgentId,
  onLoadingChange,
}: MemoryPanelProps) {
  const client = useServerClient();
  const [activeTab, setActiveTab] = useState<(typeof tabs)[number]["value"]>("cards");
  const [agentId, setAgentId] = useState(initialAgentId);
  useLayoutEffect(() => setAgentId(initialAgentId), [initialAgentId, workspaceId]);
  const selectedAgentId =
    agents.find((agent) => agent.id === agentId)?.id ??
    agents.find((agent) => agent.isDefault)?.id ??
    agents[0]?.id ??
    "";
  const [summary, setSummary] = useState<SessionTokenSummaryResponse | null>(null);
  // Keep drafts mounted across disconnects. A different server may answer on reconnect,
  // so suspend all background reads until its independent usage endpoint confirms availability.
  const [library, setLibrary] = useState<"enabled" | "paused" | "disabled">();
  const ready = connected && library === "enabled";
  const [summaryRevision, setSummaryRevision] = useState(0);
  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;
  const isRunning = Boolean(selectedAgent?.busy || selectedAgent?.state === "working");
  const hasContext = selectedAgent?.context !== undefined;
  const model = selectedAgent?.model;
  const backend = selectedAgent?.backend;
  const previousAgent = useRef({
    workspaceId,
    selectedAgentId,
    isRunning,
    hasContext,
    model,
    backend,
  });
  useLayoutEffect(() => {
    const prev = previousAgent.current;
    previousAgent.current = { workspaceId, selectedAgentId, isRunning, hasContext, model, backend };
    if (prev.workspaceId !== workspaceId) {
      setSummary(null);
    } else if (prev.selectedAgentId === selectedAgentId) {
      const cleared = prev.hasContext && !hasContext;
      if (cleared) setSummary(null);
      if (
        cleared ||
        (prev.isRunning && !isRunning) ||
        prev.model !== model ||
        prev.backend !== backend
      )
        setSummaryRevision((value) => value + 1);
    }
  }, [workspaceId, selectedAgentId, isRunning, hasContext, model, backend]);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof fetchMemorySettings>> | null>(
    null,
  );
  const settings = snapshot?.settings ?? null;
  const settingsRef = useRef(settings);
  useLayoutEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  const settingsRequest = useRef(0);
  const wsStatusEpoch = useRef(0);
  const reloadSettingsRef = useRef<() => Promise<void>>(async () => {});
  const embedderRef = useRef<EmbedderRuntimeStatus | null>(null);
  const [embedder, setEmbedder] = useState<EmbedderRuntimeStatus | null>(null);
  const updateEmbedder = (status: EmbedderRuntimeStatus) => {
    embedderRef.current = status;
    setEmbedder(status);
  };
  const [activeJob, setActiveJob] = useState<MemoryJobSummary | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const refreshCards = () => setRefreshVersion((version) => version + 1);
  const loading = summaryLoading || (ready && (libraryLoading || statsLoading));

  useLayoutEffect(() => {
    onLoadingChange(loading);
    return () => onLoadingChange(true);
  }, [loading, onLoadingChange]);

  useEffect(() => {
    if (!connected) {
      setLibrary((state) => (state === "enabled" ? "paused" : state));
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setSummaryLoading(true);
    setSummaryError(null);
    void fetchSessionTokenSummary(workspaceId, selectedAgentId, signal)
      .then((result) => {
        if (signal.aborted) return;
        setSummary(result);
        setLibrary(result.memoryEnabled ? "enabled" : "disabled");
      })
      .catch((error: Error) => {
        if (!signal.aborted) setSummaryError(error.message);
      })
      .finally(() => {
        if (!signal.aborted) setSummaryLoading(false);
      });
    return () => controller.abort();
  }, [workspaceId, selectedAgentId, connected, refreshToken, retry, summaryRevision]);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLibraryLoading(true);
    setLibraryError(null);
    // A live update can overtake the opening HTTP snapshots.
    let receivedStatus = false;
    let receivedJob = false;
    const loadSettings = async () => {
      const request = ++settingsRequest.current;
      try {
        const result = await fetchMemorySettings(false, signal);
        if (signal.aborted || request !== settingsRequest.current) return;
        setSnapshot(result);
        if (!receivedStatus) updateEmbedder(result.embedder);
      } catch (error) {
        if (!signal.aborted && request === settingsRequest.current) setLibraryError(String(error));
      }
    };
    reloadSettingsRef.current = loadSettings;
    const unsubscribe = client.subscribeMemoryEvents((event) => {
      if (event.kind === "job_progress") {
        receivedJob = true;
        setActiveJob((prev) => reconcileActiveJob(prev, event.job, "event"));
      } else if (event.kind === "embedder_status") {
        receivedStatus = true;
        wsStatusEpoch.current++;
        const previous = embedderRef.current;
        updateEmbedder(event.status);
        if (
          settingsRef.current?.embedderMode !== event.status.mode ||
          previous?.mode !== event.status.mode ||
          previous.activeModelId !== event.status.activeModelId
        ) {
          void loadSettings();
          refreshCards();
        }
      } else if (event.kind === "cards_changed") {
        refreshCards();
      }
    });
    void Promise.allSettled([
      loadSettings(),
      fetchMemoryJobs(signal).then(({ jobs }) => {
        if (signal.aborted || receivedJob) return;
        setActiveJob((prev) => reconcileJobsSnapshot(prev, jobs));
      }),
    ]).then((results) => {
      if (signal.aborted) return;
      const failure = results.find((result) => result.status === "rejected");
      if (failure) setLibraryError(String(failure.reason));
      setLibraryLoading(false);
    });
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [client, ready, refreshToken]);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    setStatsLoading(true);
    void fetchMemoryStats(signal)
      .then((result) => {
        if (signal.aborted) return;
        setStats(result);
        setStatsError(null);
      })
      .catch((error: Error) => {
        if (!signal.aborted) setStatsError(error.message);
      })
      .finally(() => {
        if (!signal.aborted) setStatsLoading(false);
      });
    return () => controller.abort();
  }, [ready, refreshToken, refreshVersion]);

  return (
    <div className="mem-root">
      <SessionTokenSection
        agents={agents}
        selectedAgentId={selectedAgentId}
        onSelectAgent={setAgentId}
        summary={
          summary?.workspaceId === workspaceId &&
          (!selectedAgentId || summary.agents.some((agent) => agent.agentId === selectedAgentId))
            ? summary
            : null
        }
        loading={summaryLoading}
        error={summaryError}
        onRetry={() => setRetry((value) => value + 1)}
      />
      {library === "disabled" && (
        <section className="mem-section">
          <div className="mem-off">
            <Icon name="sparkles" />
            <div>
              <h4>Memory is off by default</h4>
              <p>
                To keep memories across sessions, set <code>enabled = true</code> under{" "}
                <code>[memory]</code> in <code>config.toml</code> and restart YAAT.
              </p>
            </div>
          </div>
        </section>
      )}
      {(library === "enabled" || library === "paused") && (
        <>
          <SessionMemorySection
            key={JSON.stringify([workspaceId, selectedAgentId])}
            workspaceId={workspaceId}
            agentId={selectedAgentId}
            refreshVersion={ready ? refreshVersion + refreshToken : null}
            summaryRevision={summaryRevision}
            onCardsChanged={refreshCards}
            onOpenSandbox={() => setActiveTab("sandbox")}
          />
          <section className="mem-section mem-library" aria-label="Global Memory Library">
            <SegmentedControl
              label="Memory library"
              options={tabs}
              value={activeTab}
              onChange={setActiveTab}
            />
            {statsError && <ErrorBanner message={statsError} />}
            {libraryError && <ErrorBanner message={libraryError} />}
            {activeTab === "cards" && (
              <CardsTab
                refreshVersion={ready ? refreshVersion + refreshToken : null}
                onDataChanged={refreshCards}
              />
            )}
            {activeTab === "import" && (
              <ImportTab
                settings={settings}
                embedder={embedder}
                activeJob={activeJob}
                onCommitted={refreshCards}
              />
            )}
            {activeTab === "settings" && !settings && libraryLoading && (
              <BrowserNote role="status">Loading memory settings…</BrowserNote>
            )}
            {activeTab === "sandbox" && <SandboxTab />}
            {activeTab === "settings" && snapshot && (
              <SettingsTab
                settings={snapshot.settings}
                stats={stats}
                settingsModelId={snapshot.embedder.activeModelId}
                embedder={embedder}
                activeJob={activeJob}
                captureStatusEpoch={() => wsStatusEpoch.current}
                onUpdated={(next, startedEpoch) => {
                  const live = embedderRef.current;
                  const overtaken =
                    wsStatusEpoch.current > startedEpoch &&
                    (wsStatusEpoch.current > startedEpoch + 1 ||
                      live?.mode !== next.embedder.mode ||
                      live?.activeModelId !== next.embedder.activeModelId);
                  if (overtaken) {
                    void reloadSettingsRef.current();
                    refreshCards();
                    return;
                  }
                  settingsRequest.current++;
                  setSnapshot(next);
                  updateEmbedder(next.embedder);
                  refreshCards();
                }}
                onEmbedderChanged={updateEmbedder}
                onJobStarted={(job) =>
                  setActiveJob((prev) => reconcileActiveJob(prev, job, "start"))
                }
              />
            )}
          </section>
        </>
      )}
    </div>
  );
}
