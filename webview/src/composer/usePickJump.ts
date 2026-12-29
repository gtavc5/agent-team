import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { jumpToPreview } from "../media/previewSelection";
import { revealMark } from "../viewport/revealMark";
import type { TranscriptReader } from "../viewport/transcriptReader";
import type { PickItem } from "./multiSelect";
import { anchoredBox, anchorHost } from "./regionCapture";

export function usePickJump(
  messages: RefObject<HTMLDivElement | null>,
  workspaceId: string,
  editing: PickItem | null,
  jumpToMark?: TranscriptReader["jumpToMark"],
) {
  const pending = useRef<AbortController | null>(null);
  const request = useRef<PickItem | null>(null);
  useLayoutEffect(() => {
    const pick = request.current;
    if (!pick || pick.key !== editing?.key) pending.current?.abort();
  }, [editing?.key]);
  useLayoutEffect(() => () => pending.current?.abort(), [workspaceId]);

  return useCallback(
    (pick: PickItem) => {
      pending.current?.abort();
      request.current = pick;
      const controller = new AbortController();
      pending.current = controller;
      const { signal } = controller;
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
        window.addEventListener(type, () => controller.abort(), {
          capture: true,
          passive: true,
          signal,
        });
      if (pick.previewId) {
        const id = pick.previewId;
        requestAnimationFrame(() => {
          if (!signal.aborted) jumpToPreview(id, pick.key);
        });
        return;
      }
      const box = pick.region?.viewportRect;
      const anchor = pick.region?.scrollAnchor;
      const page = pick.messageId === "__page__";
      const host = page ? anchor && anchorHost(anchor) : messages.current;
      const strips = () =>
        Array.from(
          document.querySelectorAll<HTMLElement>(
            `${box ? ".page-box-strip" : ".ink-strip"}[data-pick-key="${CSS.escape(pick.key)}"][data-editing="true"]`,
          ),
        );
      const arrive = () => {
        if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        for (const strip of strips()) {
          strip.classList.add("is-jump-pulsing");
          strip.addEventListener("animationend", () => strip.classList.remove("is-jump-pulsing"), {
            once: true,
          });
        }
      };
      if (!host?.isConnected) {
        requestAnimationFrame(() => {
          if (!signal.aborted) arrive();
        });
        return;
      }
      const locate = () => {
        const avoid =
          host === messages.current
            ? document.querySelector(".pick-shell:popover-open")?.getBoundingClientRect()
            : undefined;
        if (box && anchor) {
          const inner = anchorHost(anchor);
          if (!inner) return null;
          if (inner !== host) {
            inner.scrollTo({
              left: anchor.left + (box.width - inner.clientWidth) / 2,
              top: anchor.top + (box.height - inner.clientHeight) / 2,
              behavior: "instant",
            });
          }
          const r = anchoredBox(inner, anchor, box);
          return { x: page ? r.left + r.width / 2 : undefined, y: r.top + r.height / 2, avoid };
        }
        const rects = strips().map((strip) => strip.getBoundingClientRect());
        if (!rects.length) return null;
        return {
          y: (Math.min(...rects.map((r) => r.top)) + Math.max(...rects.map((r) => r.bottom))) / 2,
          avoid,
        };
      };
      const mark = { signal, locate, arrive };
      if (page) revealMark(host, mark);
      else
        jumpToMark?.(
          pick.messageId,
          pick.sourceWsId === workspaceId ? undefined : pick.sourceWsId,
          mark,
        );
    },
    [messages, workspaceId, jumpToMark],
  );
}
