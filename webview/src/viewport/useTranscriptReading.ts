import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isLatestMessageVisible } from "./jumpLatest";
import type { Message, Workspace } from "../domain/client";
import {
  readingAnchorElement,
  rememberReadingPosition,
  restoreReadingPosition,
  type ReadingPosition,
} from "./readingAnchor";
import { attachTranscriptTailSlack, watchForwardTranscriptScroll } from "./transcriptTailSlack";
import { useTranscriptWindow } from "./useTranscriptWindow";
import { healViewport, isAtBottom, settleScroller } from "./viewportHeal";
import { useVisualViewport } from "./useVisualViewport";

// History lookup stays contiguous and bounded even when its target is missing.
const JUMP_PAGE = 200;
const JUMP_MAX_PAGES = 10;
const NO_MESSAGES: Message[] = [];

type TranscriptConnection = {
  connected: boolean;
  snapshotReady: boolean;
  connectionEpoch: number;
  setActiveTranscript: (workspaceId: string | null) => void;
  hasError: boolean;
  loadMessages: (wsId: string, before?: number, pageSize?: number) => boolean;
};

export function useTranscriptReading({
  appRef,
  textareaRef,
  activeWsId,
  activeWs,
  connected,
  snapshotReady,
  connectionEpoch,
  setActiveTranscript,
  hasError,
  loadMessages,
  setNotice,
}: TranscriptConnection & {
  appRef: RefObject<HTMLDivElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  activeWsId: string | null;
  activeWs: Workspace | undefined;
  setNotice: (notice: string) => void;
}) {
  const activeWsIdRef = useRef(activeWsId);
  activeWsIdRef.current = activeWsId;
  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;
  const activeLoaded = !activeWs || !!activeWs.messagesLoaded;
  const forgetReadingPosition = useCallback((id: string) => {
    readingPositions.current.delete(id);
  }, []);
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);
  const [following, setFollowing] = useState(true);
  const [latestVisible, setLatestVisible] = useState(true);
  const readingPositions = useRef(new Map<string, ReadingPosition>());
  const readingSession = useRef<string | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const tailSlack = useRef<ReturnType<typeof attachTranscriptTailSlack> | null>(null);
  const reconcileTailSlack = useCallback(() => tailSlack.current?.reconcile(), []);

  const saveReadingPosition = useCallback(() => {
    const ws = activeWsRef.current;
    const el = messagesContainerRef.current;
    if (!el || !ws?.messagesLoaded || readingSession.current !== ws.id) return;
    const position = rememberReadingPosition(el, stuckToBottomRef.current);
    if (!position.following && position.id) {
      position.timestamp = ws.messages.find((m) => `msg-${m.id}` === position.id)?.timestamp;
    }
    readingPositions.current.set(ws.id, position);
  }, []);

  // Fetch older pages until the jump target is loaded, keeping history contiguous.
  const [pendingJump, setPendingJump] = useState<{
    wsId: string;
    msgId: string;
    pages: number;
    fromSearch: boolean;
  } | null>(null);
  // Prepending shifts existing rows. Keep the measured, visible anchor
  // through the window selection on the same commit (including on Safari).
  const anchorRef = useRef<{
    wsId: string;
    firstId: string;
    height: number;
    top: number;
    position: ReadingPosition;
  } | null>(null);
  const transcriptMessages = activeWs?.messages ?? NO_MESSAGES;
  const previousPage = anchorRef.current;
  const prependAnchor =
    previousPage &&
    previousPage.wsId === activeWs?.id &&
    previousPage.firstId !== transcriptMessages[0]?.id &&
    previousPage.position.following === false
      ? previousPage.position
      : undefined;
  const getReadingPosition = useCallback((id: string) => readingPositions.current.get(id), []);
  const transcript = useTranscriptWindow({
    workspaceId: activeWs?.id,
    messages: activeWs?.messagesLoaded ? transcriptMessages : undefined,
    getReadingPosition,
    prependAnchor,
    jumpId: pendingJump && pendingJump.wsId === activeWsId ? `msg-${pendingJump.msgId}` : undefined,
    scroller: messagesContainerRef,
    onRowsResize: reconcileTailSlack,
  });
  const { moveTo: setTranscriptPosition, reflowing } = transcript;
  const jumpHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearJumpHighlight = useCallback(() => {
    clearTimeout(jumpHighlightTimerRef.current);
  }, []);
  useLayoutEffect(() => {
    setHighlightMsgId(null);
    return clearJumpHighlight;
  }, [activeWsId, clearJumpHighlight]);

  const startJump = useCallback(
    (wsId: string, msgId: string, fromSearch: boolean) => {
      const el = messagesContainerRef.current;
      tailSlack.current?.finishMotions();
      if (el && wsId === readingSession.current && tailSlack.current?.active) {
        tailSlack.current.clear();
        jumpScrollTopRef.current = lastScrollTopRef.current = el.scrollTop;
        saveReadingPosition();
      }
      clearJumpHighlight();
      setHighlightMsgId(null);
      setPendingJump({ wsId, msgId, pages: 0, fromSearch });
    },
    [clearJumpHighlight, saveReadingPosition],
  );
  const jumpToMessageInActiveWs = useCallback(
    (msgId: string) => {
      const wsId = activeWsIdRef.current;
      if (wsId) startJump(wsId, msgId, false);
    },
    [startJump],
  );

  useLayoutEffect(() => setActiveTranscript(activeWsId), [activeWsId, setActiveTranscript]);
  const [coldPage, setColdPage] = useState<{ id: string; epoch: number; pending: boolean } | null>(
    null,
  );
  const requestNewest = useCallback(
    (id: string) => {
      const ws = activeWsRef.current;
      const sent = loadMessages(id);
      if (ws?.id === id && !ws.messagesLoaded && !ws.messages.length) {
        setColdPage({ id, epoch: connectionEpoch, pending: sent });
      }
    },
    [connectionEpoch, loadMessages],
  );
  // Also on every reconnect: the newest page resyncs in place, without
  // touching the draft or the reader's scroll position.
  useLayoutEffect(() => {
    if (activeWsId && connected && snapshotReady) requestNewest(activeWsId);
  }, [activeWsId, connected, snapshotReady, requestNewest]);
  useLayoutEffect(() => {
    if (!coldPage) return;
    if (activeLoaded || transcriptMessages.length || !connected) setColdPage(null);
    else if (hasError && coldPage.pending) setColdPage({ ...coldPage, pending: false });
  }, [activeLoaded, transcriptMessages.length, connected, hasError, coldPage]);

  // The open workspace dropped its history (archived while in view, e.g. by
  // a project's lead): fetch it again rather than spin until a switch.
  const loadedRef = useRef({ id: activeWsId, loaded: activeLoaded });
  useLayoutEffect(() => {
    const prev = loadedRef.current;
    loadedRef.current = { id: activeWsId, loaded: activeLoaded };
    if (connected && activeWsId && prev.id === activeWsId && prev.loaded && !activeLoaded) {
      requestNewest(activeWsId);
    }
  }, [activeWsId, activeLoaded, connected, requestNewest]);

  const rememberHistoryAnchor = useCallback((wsId: string, firstId: string) => {
    const el = messagesContainerRef.current;
    if (el) {
      anchorRef.current = {
        wsId,
        firstId,
        height: el.scrollHeight,
        top: el.scrollTop,
        position: rememberReadingPosition(el, false),
      };
    }
  }, []);
  const onMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    const ws = activeWsRef.current;
    if (!el || !ws || readingSession.current !== ws.id || ws.loadingOlder) return;
    if (el.scrollTop < 80 && ws.hasMore) {
      const oldest = ws.messages[0];
      if (oldest) {
        rememberHistoryAnchor(ws.id, oldest.id);
        loadMessages(ws.id, oldest.timestamp);
      }
    }
  }, [loadMessages, rememberHistoryAnchor]);

  const prevMsgCountRef = useRef(0);
  // Whether a growing reply keeps the view pinned to its end. Any upward
  // scroll lets go (a finger dragging back to reread moves a few pixels per
  // frame, far less than "scrolled up"); the very bottom takes hold again.
  const stuckToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const jumpScrollTopRef = useRef<number | null>(null);
  const wasStreamingRef = useRef(false);
  const isFollowingTail = useCallback(() => stuckToBottomRef.current, []);
  const healReadingViewport = useCallback(() => {
    healViewport(appRef.current, messagesContainerRef.current, isFollowingTail());
  }, [appRef, isFollowingTail]);
  const beforeViewportResize = useCallback((composerFocused: boolean) => {
    const el = messagesContainerRef.current;
    const following = stuckToBottomRef.current;
    // The new box can put the old tail out of view. Measure before updating CSS.
    const pin = following && (composerFocused || (!!el && el.clientHeight > 0 && isAtBottom(el)));
    return (keyboardChanged: boolean) => {
      if (following && composerFocused && el) el.scrollTop = el.scrollHeight;
      if (keyboardChanged) requestAnimationFrame(() => settleScroller(el, pin));
    };
  }, []);
  useVisualViewport(textareaRef, beforeViewportResize, healReadingViewport);

  const syncLatestVisible = useCallback(() => {
    const ws = activeWsRef.current;
    const el = messagesContainerRef.current;
    if (!el || !ws?.messagesLoaded || ws.messages.length === 0) {
      setLatestVisible(false);
      return;
    }
    const latestId = ws.messages[ws.messages.length - 1]?.id;
    setLatestVisible(isLatestMessageVisible(el, latestId));
  }, []);

  useLayoutEffect(() => {
    const host = messagesContainerRef.current;
    const content = transcript.content.current;
    if (!host || !content) return;
    const reader = attachTranscriptTailSlack(host, content, () => {
      if (readingSession.current !== activeWsIdRef.current) return;
      stuckToBottomRef.current = false;
      lastScrollTopRef.current = host.scrollTop;
      setFollowing(false);
      saveReadingPosition();
      syncLatestVisible();
    });
    tailSlack.current = reader;
    const unwatch = watchForwardTranscriptScroll(
      host,
      () =>
        readingSession.current === activeWsIdRef.current &&
        (reader.active || (!stuckToBottomRef.current && isAtBottom(host, 1))),
      () => {
        reader.clear();
        const following = isAtBottom(host, 1);
        stuckToBottomRef.current = following;
        lastScrollTopRef.current = host.scrollTop;
        setFollowing(following);
        saveReadingPosition();
        syncLatestVisible();
      },
    );
    return () => {
      unwatch();
      reader.dispose();
      tailSlack.current = null;
    };
  }, [activeWs?.id, saveReadingPosition, syncLatestVisible, transcript.content]);

  const onMessagesScrollTrack = () => {
    const el = messagesContainerRef.current;
    // Rewrapping a tall row can clamp scrollTop to the old window's end.
    // Its width observer restores the reader against the new spacers.
    if (!el) return;
    if (
      !stuckToBottomRef.current &&
      el.scrollTop < lastScrollTopRef.current &&
      isAtBottom(el, 1) &&
      reflowing()
    )
      return;
    const anchor = anchorRef.current;
    if (anchor && anchor.wsId === activeWsIdRef.current) {
      // Keep the reader's latest position if they scroll while a page is in flight.
      anchor.height = el.scrollHeight;
      anchor.top = el.scrollTop;
      anchor.position = rememberReadingPosition(el, false);
    }
    syncLatestVisible();
    // A jump is not a request to reattach to the bottom or load another page.
    const jumpTop = jumpScrollTopRef.current;
    jumpScrollTopRef.current = null;
    if (jumpTop === el.scrollTop || readingSession.current !== activeWsIdRef.current) return;
    const moved = el.scrollTop !== lastScrollTopRef.current;
    const upward = el.scrollTop < lastScrollTopRef.current;
    const hadSlack = tailSlack.current?.active;
    const wasFollowing = stuckToBottomRef.current;
    if (upward) tailSlack.current?.trim(el.scrollTop);
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (!(hadSlack && upward) && isAtBottom(el, 1)) stuckToBottomRef.current = true;
    else if (moved && (upward || distFromBottom > 150)) {
      stuckToBottomRef.current = false;
    }
    lastScrollTopRef.current = el.scrollTop;
    setFollowing(stuckToBottomRef.current);
    // Commit the visible window before reading an anchor from a spacer.
    if (transcript.track(el, stuckToBottomRef.current, true)) return;
    if (moved || wasFollowing !== stuckToBottomRef.current) saveReadingPosition();
    onMessagesScroll();
  };

  // The composer growing (a long draft, the command list) takes the
  // transcript's room from below: a reader at the end stays there. Keyed on
  // the open workspace's id, not the one asked for: the transcript exists
  // once the workspace does.
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let height = el.clientHeight;
    let range = el.scrollHeight - height;
    const ro = new ResizeObserver(() => {
      const hadSlack = tailSlack.current?.active;
      reconcileTailSlack();
      const nextHeight = el.clientHeight;
      const nextRange = el.scrollHeight - nextHeight;
      const gap = nextRange - el.scrollTop;
      if (readingSession.current === activeWsIdRef.current && !reflowing()) {
        // A collapse or taller viewport can reach the end without a scroll
        // event. Never reattach a historical reader because content grew.
        if (!hadSlack && !stuckToBottomRef.current && nextRange < range && gap <= 8) {
          stuckToBottomRef.current = true;
          lastScrollTopRef.current = el.scrollTop;
          setFollowing(true);
          saveReadingPosition();
        } else if (
          stuckToBottomRef.current &&
          nextHeight < height &&
          el.scrollHeight - el.scrollTop - height <= 8 &&
          gap > 1
        ) {
          el.scrollTop = el.scrollHeight;
        } else if (
          !stuckToBottomRef.current &&
          !tailSlack.current?.pending &&
          Math.abs(el.scrollTop - lastScrollTopRef.current) < 1
        ) {
          // Safari may not anchor a row when a deferred detail, font, or
          // spacer above it changes height. Don't undo an actual native
          // scroll (including the bottom collapse control's focus jump).
          const saved = readingPositions.current.get(readingSession.current ?? "");
          if (saved?.following === false && readingAnchorElement(el, saved.id)) {
            restoreReadingPosition(el, saved);
            lastScrollTopRef.current = el.scrollTop;
          }
        }
      }
      syncLatestVisible();
      height = nextHeight;
      range = nextRange;
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [activeWs?.id, reconcileTailSlack, reflowing, saveReadingPosition, syncLatestVisible]);

  const followTail = useCallback(
    (el: HTMLElement) => {
      if (!stuckToBottomRef.current) return;
      // Native scrolling changes scrollTop before its scroll event is delivered.
      // An intervening stream commit must not undo the reader's upward move.
      if (el.scrollTop < lastScrollTopRef.current && !isAtBottom(el, 1)) {
        stuckToBottomRef.current = false;
        setFollowing(false);
        saveReadingPosition();
      } else {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      }
    },
    [saveReadingPosition],
  );

  const committedGeometry = useRef(transcript.geometry);
  // Follow the conversation while the reader is at the bottom: a new
  // message scrolls into view, a streaming one keeps the end pinned. Only
  // while something streams (or just finished): a reply growing because the
  // reader opened a box must stay where they tapped.
  useLayoutEffect(() => {
    reconcileTailSlack();
    const geometryChanged = committedGeometry.current !== transcript.geometry;
    committedGeometry.current = transcript.geometry;
    const msgs = transcriptMessages;
    const el = messagesContainerRef.current;
    if (!el || !activeWs || !activeWs.messagesLoaded) {
      readingSession.current = null;
      syncLatestVisible();
      return;
    }
    const saved = readingPositions.current.get(activeWs.id) ?? { following: true };
    const oldest = msgs[0];
    // The newest page can be disjoint even if cached history let us restore first.
    if (
      !saved.following &&
      saved.timestamp != null &&
      activeWs.hasMore &&
      oldest &&
      oldest.timestamp >= saved.timestamp &&
      !transcript.geometry.indexById.has(saved.id ?? "")
    ) {
      readingSession.current = null;
      stuckToBottomRef.current = false;
      setFollowing(false);
      syncLatestVisible();
      if (connected && snapshotReady && !activeWs.loadingOlder)
        loadMessages(activeWs.id, oldest.timestamp, JUMP_PAGE);
      return;
    }
    if (readingSession.current !== activeWs.id) {
      stuckToBottomRef.current = saved.following;
      setFollowing(saved.following);
      readingSession.current = activeWs.id;
      anchorRef.current = null;
      transcript.pendingRestore.current = null;
      prevMsgCountRef.current = msgs.length;
      wasStreamingRef.current = msgs.some((m) => m.status === "streaming");
      restoreReadingPosition(el, saved);
      jumpScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      syncLatestVisible();
      return;
    }
    const pending = transcript.pendingRestore.current;
    if (pending?.workspaceId === activeWs.id) {
      transcript.pendingRestore.current = null;
      restoreReadingPosition(el, pending.position);
      jumpScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      saveReadingPosition();
      syncLatestVisible();
      if (pending.backfill) onMessagesScroll();
    }
    const prevCount = prevMsgCountRef.current;
    prevMsgCountRef.current = msgs.length;
    const streaming = msgs.some((m) => m.status === "streaming");
    const wasStreaming = wasStreamingRef.current;
    wasStreamingRef.current = streaming;
    const anchor = anchorRef.current;
    if (anchor && el && anchor.wsId === activeWs?.id && msgs[0]?.id !== anchor.firstId) {
      anchorRef.current = null;
      const position = anchor.position;
      // Relative coordinates include any compensation performed by the browser.
      if (!position.following && position.id && readingAnchorElement(el, position.id)) {
        restoreReadingPosition(el, position);
        // Replacing estimated spacers with newly measured rows can change
        // the range again. Carry the same measured anchor into that commit.
        setTranscriptPosition(position);
      } else {
        el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
      }
      jumpScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      saveReadingPosition();
      syncLatestVisible();
      return;
    }
    if (
      geometryChanged &&
      !pending &&
      !stuckToBottomRef.current &&
      !tailSlack.current?.pending &&
      !saved.following &&
      Math.abs(el.scrollTop - lastScrollTopRef.current) < 1 &&
      readingAnchorElement(el, saved.id)
    ) {
      // A refreshed page can change spacer estimates without resizing the
      // viewport. Restore before window tracking mistakes that shift for input.
      restoreReadingPosition(el, saved);
      jumpScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      saveReadingPosition();
    }
    if (msgs.length > prevCount || streaming || wasStreaming) followTail(el);
    syncLatestVisible();
  }, [
    activeWs,
    connected,
    followTail,
    loadMessages,
    onMessagesScroll,
    reconcileTailSlack,
    setTranscriptPosition,
    saveReadingPosition,
    snapshotReady,
    syncLatestVisible,
    transcript.geometry,
    transcript.pendingRestore,
    transcriptMessages,
  ]);

  // A starting row can grow the tail without adding a message.
  const onStartingRow = useCallback(
    (row: HTMLDivElement | null) => {
      const el = messagesContainerRef.current;
      if (row && el) followTail(el);
      syncLatestVisible();
    },
    [followTail, syncLatestVisible],
  );

  // A paged lookup may outlive the click. Fresh input belongs to the reader,
  // not to the lookup; let an outstanding page arrive without seeking again.
  useEffect(() => {
    if (!pendingJump) return;
    const cancel = () => setPendingJump(null);
    const inputs = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    for (const type of inputs)
      window.addEventListener(type, cancel, { capture: true, passive: true });
    return () => {
      for (const type of inputs) window.removeEventListener(type, cancel, true);
    };
  }, [pendingJump]);

  const jumpToLatest = () => {
    const el = messagesContainerRef.current;
    if (!el) return;
    tailSlack.current?.finishMotions();
    setPendingJump(null);
    clearJumpHighlight();
    setHighlightMsgId(null);
    jumpScrollTopRef.current = null;
    anchorRef.current = null;
    tailSlack.current?.clear();
    stuckToBottomRef.current = true;
    setTranscriptPosition({ following: true });
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    if (activeWsId) readingPositions.current.set(activeWsId, { following: true });
    setFollowing(true);
    setLatestVisible(true);
  };

  useLayoutEffect(() => {
    const jump = pendingJump;
    if (!jump) return;
    if (activeWsId !== jump.wsId) {
      // The reader went elsewhere: coming back later must not resume it.
      setPendingJump(null);
      return;
    }
    if (!activeWs || !activeWs.messagesLoaded) return;
    if (transcript.geometry.indexById.has(`msg-${jump.msgId}`)) {
      const target = document.getElementById(`msg-${jump.msgId}`);
      const scroller = messagesContainerRef.current;
      if (!target || !scroller?.contains(target)) return;
      tailSlack.current?.finishMotions();
      tailSlack.current?.clear();
      setPendingJump(null);
      setHighlightMsgId(jump.msgId);
      stuckToBottomRef.current = false;
      setFollowing(false);
      const before = scroller.scrollTop;
      if (!jump.fromSearch) target.focus({ preventScroll: true });
      target.scrollIntoView({ behavior: "instant", block: "center" });
      const after = scroller.scrollTop;
      lastScrollTopRef.current = after;
      // Keep the target and its measured alignment when the next window
      // replaces the jump/prepend window. A tall target can be centered deep inside.
      setTranscriptPosition({
        following: false,
        id: target.id,
        offset: target.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
        top: after,
      });
      saveReadingPosition();
      if (after !== before) jumpScrollTopRef.current = after;
      syncLatestVisible();
      jumpHighlightTimerRef.current = setTimeout(() => setHighlightMsgId(null), 2000);
      return;
    }
    if (!connected || !snapshotReady || activeWs.loadingOlder) return;
    const oldest = activeWs.messages[0];
    if (activeWs.hasMore && oldest && jump.pages < JUMP_MAX_PAGES) {
      // Keep the viewport anchored in case the target never turns up.
      rememberHistoryAnchor(activeWs.id, oldest.id);
      loadMessages(activeWs.id, oldest.timestamp, JUMP_PAGE);
      setPendingJump({ ...jump, pages: jump.pages + 1 });
    } else {
      setPendingJump(null);
      if (jump.fromSearch) setNotice("That message is no longer in the history.");
    }
  }, [
    setNotice,
    pendingJump,
    activeWsId,
    activeWs,
    connected,
    snapshotReady,
    loadMessages,
    rememberHistoryAnchor,
    saveReadingPosition,
    setTranscriptPosition,
    syncLatestVisible,
    transcript.geometry,
  ]);

  // Check the committed window after restoring the reader or focusing a jump.
  useLayoutEffect(() => {
    const el = messagesContainerRef.current;
    if (el && activeWs?.messagesLoaded && readingSession.current === activeWs.id)
      transcript.track(el, stuckToBottomRef.current);
  });

  return {
    activeLoaded,
    coldPage,
    messagesContainerRef,
    transcriptMessages,
    transcript,
    following,
    isFollowingTail,
    latestVisible,
    highlightMsgId,
    onStartingRow,
    onMessagesScrollTrack,
    startJump,
    jumpToMessageInActiveWs,
    jumpToLatest,
    saveReadingPosition,
    forgetReadingPosition,
  };
}
