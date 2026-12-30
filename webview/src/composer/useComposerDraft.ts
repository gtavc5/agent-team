import { asideMentions } from "../../../shared/mentions";
import { defaultAsideTargetId } from "../domain/client";
import { useServerClient } from "../state/serverContext";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  ComposerDraftStore,
  type ComposerDraftContext,
  type ComposerDraftSnapshot,
} from "./draftStore";

export function useComposerDraftController(ctx: ComposerDraftContext): ComposerDraftStore {
  const client = useServerClient();
  const usesPi: NonNullable<ComposerDraftContext["usesPi"]> = (
    wsId,
    scope,
    text,
    target,
    retry,
  ) => {
    const state = client.getState();
    if (scope?.kind === "draft") {
      const mentions = asideMentions(text, scope.picks);
      const picks = mentions.length ? mentions.map((m) => m.agent) : scope.picks;
      return picks.some((pick) => state.models.find((m) => m.id === pick.model)?.backend === "pi");
    }
    if (scope?.kind === "live") {
      const aside = state.asides.find((a) => a.id === scope.asideId);
      if (!aside) return false;
      const agents = aside.agents.map((a) => ({
        ...a,
        presetName: aside.aside?.advisors[a.id]?.presetName,
      }));
      const mentions = asideMentions(text, agents);
      const ids =
        retry ??
        (mentions.length
          ? mentions.map((m) => m.agent.id)
          : [scope.targetAgentId ?? defaultAsideTargetId(aside.messages, agents)]);
      return agents.some((a) => a.backend === "pi" && ids.includes(a.id));
    }
    // Uploads may outlive a roster update. Follow the displayed id, not a new default.
    const agent = state.workspaces
      .find((ws) => ws.id === wsId)
      ?.agents.find((a) => a.id === target);
    return (agent?.backend ?? state.models.find((m) => m.id === agent?.model)?.backend) === "pi";
  };
  const storeRef = useRef<ComposerDraftStore | null>(null);
  if (!storeRef.current) storeRef.current = new ComposerDraftStore(ctx);
  const store = storeRef.current;
  store.syncContext({ ...ctx, usesPi });
  useLayoutEffect(() => {
    store.presentActiveDraft();
  }, [store, ctx.workspaceId, ctx.hasComposer]);
  useLayoutEffect(() => store.publishSnapshot(), [store, ctx.agents]);
  return store;
}

export function useComposerDraftState(store: ComposerDraftStore): ComposerDraftSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
