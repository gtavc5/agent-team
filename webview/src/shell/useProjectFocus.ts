import { useCallback, useEffect, useRef, useState } from "react";
import { useProject, useServerClient, useServerSelector } from "../state/serverContext";
import { readSetting, writeSetting } from "../workspace/viewSettings";

export function useProjectFocus(activeId: string | null) {
  const client = useServerClient();
  const generation = useRef(0);
  const [pin, setPin] = useState(() => readSetting("committedProjectId"));
  const [peek, setPeek] = useState(() => readSetting("peekWsId"));
  const activeProject = useServerSelector(
    (s) => s.workspaces.find((w) => w.id === activeId)?.projectLink?.projectId,
  );
  const ready = useServerSelector((s) => s.snapshotReady);
  const previous = useProject(pin ?? undefined);
  const target = useProject(activeProject);
  const fallback = useServerSelector((s) => s.projects.find((p) => !p.archivedAt)?.id);
  const currentId =
    target && !target.archivedAt && peek !== activeId
      ? target.id
      : previous && !previous.archivedAt
        ? previous.id
        : (fallback ?? null);
  const current = useProject(currentId ?? undefined);
  const peekWsId = target && target.id !== currentId && peek === activeId ? activeId : null;
  const [backId, setBackId] = useState(() => readSetting("committedWsId"));

  useEffect(() => {
    if (!ready) return;
    if (currentId !== pin) setPin(currentId);
    writeSetting("committedProjectId", currentId);
    writeSetting("peekWsId", peekWsId);
    if (currentId && currentId === activeProject && activeId) {
      setBackId(activeId);
      writeSetting("committedWsId", activeId);
    }
  }, [ready, activeId, activeProject, currentId, pin, peekWsId]);

  const navigate = useCallback(
    (peekId: string | null) => {
      generation.current++;
      const linked =
        peekId && client.getState().workspaces.find((w) => w.id === peekId)?.projectLink;
      setPeek(linked && linked.projectId !== currentId ? peekId : null);
    },
    [client, currentId],
  );
  // Capture at submission, before the transport waits for a liveness probe.
  // Switching away and back to the same room invalidates an earlier receipt.
  const onSubmit = useCallback((id: string) => {
    const submitted = generation.current;
    return () => {
      if (generation.current === submitted) setPeek((now) => (now === id ? null : now));
    };
  }, []);
  const back = useCallback(() => {
    const last = client.getState().workspaces.find((w) => w.id === backId);
    return last?.projectLink?.projectId === currentId ? last.id : current?.leadWorkspaceId;
  }, [backId, client, current, currentId]);
  return { current, peekWsId, navigate, onSubmit, back };
}
