import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type {
  SessionContextResponse,
  SessionContextStep,
} from "../../../../shared/session-context";
import { useMedia } from "../../ui/useMedia";
import { PHONE } from "../../ui/viewportFacts";
import {
  MIN_STEP_COLUMN_WIDTH,
  scrollTimelineTo,
  stepTrackX,
  type TimelineTooltipState,
} from "./helpers";

export function useContextTimeline(snapshot: SessionContextResponse | null, maximized: boolean) {
  const [showDurationOverlay, setShowDurationOverlay] = useState(true);
  const [tooltip, setTooltip] = useState<TimelineTooltipState | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const timelineWrapperRef = useRef<HTMLDivElement>(null);
  const isPhone = useMedia(PHONE);
  const desktopMaximized = maximized && !isPhone;
  const [timelineViewportBox, setTimelineViewportBox] = useState<{
    scrollWidth: number | null;
    wrapperHeight: number;
  }>({
    scrollWidth: null,
    wrapperHeight: 0,
  });

  const pendingOlderScrollRef = useRef<{ left: number; width: number } | null>(null);
  const pendingRevealStepRef = useRef<number | null>(null);
  const latestStepsRef = useRef<readonly SessionContextStep[]>([]);
  const timelineInitialScrollDoneRef = useRef(false);

  const steps = useMemo(() => snapshot?.timeline.steps ?? [], [snapshot?.timeline.steps]);
  latestStepsRef.current = steps;

  // Measure before initial scroll so the SVG mounts at its real width and never flashes 600px.
  useLayoutEffect(() => {
    const scrollContainer = timelineScrollRef.current;
    const wrapper = desktopMaximized ? timelineWrapperRef.current : null;
    if (!scrollContainer && !wrapper) return;
    const measure = () => {
      const measuredScroll = scrollContainer ? Math.round(scrollContainer.clientWidth) : 0;
      const scrollWidth =
        scrollContainer && (measuredScroll > 0 || typeof ResizeObserver === "undefined")
          ? measuredScroll
          : null;
      const wrapperHeight = wrapper ? Math.round(wrapper.clientHeight) : 0;
      setTimelineViewportBox((previous) =>
        previous.scrollWidth === scrollWidth && previous.wrapperHeight === wrapperHeight
          ? previous
          : { scrollWidth, wrapperHeight },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (scrollContainer) observer.observe(scrollContainer);
    if (wrapper) observer.observe(wrapper);
    return () => observer.disconnect();
  }, [snapshot, desktopMaximized]);

  useLayoutEffect(() => {
    const scrollContainer = timelineScrollRef.current;
    if (!scrollContainer || timelineViewportBox.scrollWidth === null) return;
    if (snapshot && !timelineInitialScrollDoneRef.current) {
      timelineInitialScrollDoneRef.current = true;
      scrollContainer.scrollLeft = scrollContainer.scrollWidth;
      return;
    }
    const targetRevealStep = pendingRevealStepRef.current;
    if (targetRevealStep !== null) {
      const stepIndex = steps.findIndex((step) => step.step === targetRevealStep);
      if (stepIndex >= 0) {
        pendingRevealStepRef.current = null;
        pendingOlderScrollRef.current = null;
        const targetLeft = Math.max(
          0,
          stepTrackX(stepIndex, steps.length, scrollContainer.clientWidth) -
            scrollContainer.clientWidth / 2,
        );
        scrollTimelineTo(scrollContainer, targetLeft);
        return;
      }
    }
    const savedScroll = pendingOlderScrollRef.current;
    if (savedScroll) {
      scrollContainer.scrollLeft =
        savedScroll.left + (scrollContainer.scrollWidth - savedScroll.width);
      pendingOlderScrollRef.current = null;
    }
  }, [steps, snapshot, timelineViewportBox.scrollWidth]);

  useEffect(() => {
    const scrollContainer = timelineScrollRef.current;
    if (!scrollContainer) return;
    const handleWheel = (event: WheelEvent) => {
      if (scrollContainer.scrollWidth <= scrollContainer.clientWidth) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        scrollContainer.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    };
    scrollContainer.addEventListener("wheel", handleWheel, { passive: false });
    return () => scrollContainer.removeEventListener("wheel", handleWheel);
  }, [snapshot]);

  function scrollStepIntoView(stepNumber: number) {
    const scrollContainer = timelineScrollRef.current;
    const currentSteps = latestStepsRef.current;
    if (!scrollContainer || currentSteps.length === 0) return;
    const stepIndex = currentSteps.findIndex((step) => step.step === stepNumber);
    if (stepIndex < 0) return;
    const stepX = stepTrackX(stepIndex, currentSteps.length, scrollContainer.clientWidth);
    const totalTrackWidth = Math.max(
      scrollContainer.clientWidth || 600,
      currentSteps.length * MIN_STEP_COLUMN_WIDTH + 8,
    );
    const columnWidth = (totalTrackWidth - 8) / currentSteps.length;
    if (
      stepX < scrollContainer.scrollLeft ||
      stepX + columnWidth > scrollContainer.scrollLeft + scrollContainer.clientWidth
    ) {
      scrollTimelineTo(scrollContainer, Math.max(0, stepX - scrollContainer.clientWidth / 2));
    }
  }

  function showTimelineTooltip(step: SessionContextStep, event: MouseEvent<SVGRectElement>) {
    const wrapper = timelineWrapperRef.current;
    if (!wrapper) return;
    const wrapperRect = wrapper.getBoundingClientRect();
    const targetRect = event.currentTarget.getBoundingClientRect();
    const left = Math.min(
      Math.max(48, targetRect.left - wrapperRect.left + targetRect.width / 2 - 95),
      Math.max(48, wrapperRect.width - 196),
    );
    setTooltip({ step: step.step, left });
  }

  function clearTimelineTooltip() {
    setTooltip(null);
  }

  function toggleDurationOverlay() {
    setShowDurationOverlay((previous) => !previous);
  }

  function resetInitialScroll() {
    timelineInitialScrollDoneRef.current = false;
  }

  function clearPendingScroll() {
    pendingOlderScrollRef.current = null;
    pendingRevealStepRef.current = null;
  }

  function clearPendingReveal() {
    pendingRevealStepRef.current = null;
  }

  function prepareOlderRequest(targetStep?: number) {
    pendingOlderScrollRef.current = null;
    if (targetStep !== undefined) pendingRevealStepRef.current = targetStep;
  }

  function preserveScrollBeforePrepend(targetStep?: number) {
    if (targetStep !== undefined || pendingRevealStepRef.current !== null) return;
    const scrollContainer = timelineScrollRef.current;
    pendingOlderScrollRef.current = scrollContainer
      ? { left: scrollContainer.scrollLeft, width: scrollContainer.scrollWidth }
      : null;
  }

  return {
    steps,
    desktopMaximized,
    timelineViewportBox,
    timelineScrollRef,
    timelineWrapperRef,
    showDurationOverlay,
    toggleDurationOverlay,
    tooltip,
    showTimelineTooltip,
    clearTimelineTooltip,
    scrollStepIntoView,
    resetInitialScroll,
    clearPendingScroll,
    clearPendingReveal,
    prepareOlderRequest,
    preserveScrollBeforePrepend,
  };
}

export function timelineKeyboardStep(
  key: string,
  steps: readonly SessionContextStep[],
  selectedStepIndex: number,
) {
  if (!steps.length) return;
  const currentIndex = selectedStepIndex >= 0 ? selectedStepIndex : steps.length - 1;
  const delta = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : null;
  const nextIndex =
    delta !== null
      ? currentIndex + delta
      : key === "Home"
        ? 0
        : key === "End"
          ? steps.length - 1
          : null;
  if (nextIndex === null) return;
  return steps[Math.max(0, Math.min(steps.length - 1, nextIndex))];
}
