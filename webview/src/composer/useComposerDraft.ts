import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  ComposerDraftStore,
  type ComposerDraftContext,
  type ComposerDraftSnapshot,
} from "./draftStore";

export function useComposerDraftController(ctx: ComposerDraftContext): ComposerDraftStore {
  const storeRef = useRef<ComposerDraftStore | null>(null);
  if (!storeRef.current) storeRef.current = new ComposerDraftStore(ctx);
  const store = storeRef.current;
  store.syncContext(ctx);
  useLayoutEffect(() => {
    store.presentActiveDraft();
  }, [store, ctx.workspaceId, ctx.hasComposer]);
  useLayoutEffect(() => store.publishSnapshot(), [store, ctx.agents]);
  return store;
}

export function useComposerDraftState(store: ComposerDraftStore): ComposerDraftSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
