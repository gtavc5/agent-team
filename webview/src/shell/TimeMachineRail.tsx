import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { asideTopic } from "../../../shared/aside";
import { agentPreview, replyPreview, userPreview } from "../../../shared/reply-preview";
import { isTurnInput, transcriptTurns } from "../../../shared/turns";
import type { TurnDescriptor } from "../../../shared/ws-protocol";
import { AsideAvatars, asideBundle } from "../chat/AsideCard";
import type { AsideQuoteSource, Message, Workspace } from "../domain/client";
import { useConnectionStatus, useServerClient, useServerSelector } from "../state/serverContext";
import { formatMessageTime } from "../ui/format";
import { Icon } from "../ui/Icon";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import { telemetryTarget } from "../ui/telemetryEvents";
import { rememberReadingPosition } from "../viewport/readingAnchor";
import type { TranscriptReader } from "../viewport/transcriptReader";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import "./time-machine.css";

const MobileTimeMachine = lazy(() => import("./MobileTimeMachine"));

interface RailProps {
  workspace: Workspace;
  asideByAnchor: Map<string, Workspace>;
  scroller: RefObject<HTMLDivElement | null>;
  pendingJump: boolean;
  startJump: TranscriptReader["startJump"];
  onQuote: (message: Message) => void;
  onQuoteAside: (aside: Workspace, sources: AsideQuoteSource[]) => void;
}

export function TimeMachineRail(props: RailProps) {
  const { scroller, workspace } = props;
  const phone = useMedia(PHONE);
  const touch = useMedia("(any-pointer: coarse)");
  const [fits, setFits] = useState(false);
  useLayoutEffect(() => {
    if (phone) return setFits(touch);
    const lane = scroller.current?.parentElement;
    const column = lane?.parentElement;
    if (!lane || !column || typeof ResizeObserver === "undefined") return;
    const measure = () =>
      setFits(column.getBoundingClientRect().right - lane.getBoundingClientRect().right >= 36);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    observer.observe(lane);
    return () => observer.disconnect();
  }, [scroller, phone, touch]);
  return fits && workspace.messagesLoaded ? <TurnRail {...props} phone={phone} /> : null;
}

function TurnRail({
  phone,
  workspace,
  scroller,
  asideByAnchor,
  pendingJump,
  startJump,
  onQuote,
  onQuoteAside,
}: RailProps & { phone: boolean }) {
  const { id, messages, hasMore, messagesEpoch } = workspace;
  const { connected, snapshotReady, connectionEpoch } = useConnectionStatus();
  const client = useServerClient();
  const user = useServerSelector((s) => s.user);
  const [history, setHistory] = useState<TurnDescriptor[]>();
  useEffect(() => {
    setHistory(undefined);
    if (hasMore && connected && snapshotReady && messagesEpoch === connectionEpoch)
      return client.listTurns(id, setHistory);
  }, [client, id, hasMore, connected, snapshotReady, messagesEpoch, connectionEpoch]);

  const { inputs, replies } = useMemo(() => transcriptTurns(messages), [messages]);
  // Loaded rows are a contiguous suffix. They own the live tail even if a
  // send, retry or cancellation raced the snapshot. Clean only the open card.
  const firstInputId = inputs[0]?.id;
  const prefix = useMemo(() => {
    if (!hasMore || !history) return [];
    if (!firstInputId) return history;
    const first = history.findIndex((turn) => turn.inputId === firstInputId);
    return first < 0 ? [] : history.slice(0, first);
  }, [history, hasMore, firstInputId]);
  const count = prefix.length + inputs.length;
  const [active, setActive] = useState<string>();
  const [hover, setHover] = useState<{ id: string; y: number; center: number }>();
  const ticks = useRef<HTMLDivElement>(null);
  const delay = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(delay.current), []);
  const hide = () => {
    clearTimeout(delay.current);
    setHover(undefined);
  };
  const show = (tick: EventTarget, immediate = false) => {
    if (!(tick instanceof HTMLButtonElement)) return;
    const inputId = tick.value;
    clearTimeout(delay.current);
    const open = () => {
      if (!ticks.current || !tick.isConnected) return;
      const rect = tick.getBoundingClientRect();
      const center = rect.top + rect.height / 2;
      setHover({
        id: inputId,
        center,
        y: center - ticks.current.getBoundingClientRect().top,
      });
    };
    if (immediate || hover) open();
    else delay.current = setTimeout(open, 140);
  };

  const readingTurn = () => {
    const host = scroller.current;
    if (!host) return;
    if (host.scrollHeight - host.clientHeight - host.scrollTop < 2) {
      return inputs.at(-1)?.id ?? prefix.at(-1)?.inputId;
    }
    const position = rememberReadingPosition(host, false);
    if (position.following || !position.id) return;
    const rowId = position.id.slice(4);
    const first = messages.findIndex((m) => m.id === rowId);
    for (let i = first; i >= 0; i--) {
      const m = messages[i];
      if (m.replyTo || isTurnInput(m, messages[i + 1])) {
        return m.replyTo ?? m.id;
      }
    }
    return prefix.at(-1)?.inputId ?? firstInputId;
  };
  const sync = useEffectEvent(() => setActive(readingTurn()));
  useLayoutEffect(() => {
    const host = scroller.current;
    if (phone || !host || count < 4) return;
    sync();
    host.addEventListener("scroll", sync);
    return () => host.removeEventListener("scroll", sync);
  }, [phone, scroller, firstInputId, count]);
  useLayoutEffect(() => {
    const list = ticks.current;
    const current = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (list && current && !list.matches(":hover, :focus-within"))
      list.scrollTop = current.offsetTop - list.clientHeight / 2;
  }, [active, count]);

  const go = (msgId: string, asideId?: string) => {
    hide();
    startJump(id, msgId, false, { asideId, turn: {} });
  };
  const quote = (msgId: string, loaded?: Message) => {
    hide();
    if (loaded) onQuote(loaded);
    else startJump(id, msgId, false, { turn: { quote: onQuote } });
  };
  const preview = (turnId: string) => {
    const input = inputs.find((m) => m.id === turnId);
    const remote = prefix.find((turn) => turn.inputId === turnId);
    const reply = replies.get(turnId);
    const replyId = reply?.id ?? remote?.replyId;
    const agent = workspace.agents.find((a) => a.id === (reply?.agentId ?? remote?.agentId));
    const sender = input?.from?.name ?? remote?.senderName;
    if (!input && !remote) return null;
    return (
      <>
        <TurnExcerpt
          author={
            sender ? (
              <b className="clip">{sender}</b>
            ) : (
              <Avatar
                avatar={user.avatar}
                name={user.name}
                size={18}
                color="var(--accent)"
                inline
              />
            )
          }
          timestamp={input?.timestamp ?? remote?.timestamp}
          text={input ? userPreview(input) : remote?.userPreview}
          onJump={() => go(turnId)}
          quoteLabel="Quote prompt"
          onQuote={() => quote(turnId, input)}
        />
        {replyId && (
          <TurnExcerpt
            reply
            author={
              <>
                {agent && <AgentAvatar agent={agent} size={18} inline />}
                <b className="clip">{agent?.name ?? "Agent"}</b>
              </>
            }
            timestamp={reply?.timestamp ?? remote?.replyTimestamp}
            text={reply ? agentPreview(reply) : remote?.agentPreview}
            onJump={() => go(replyId)}
            quoteLabel="Quote reply"
            onQuote={reply?.status === "streaming" ? undefined : () => quote(replyId, reply)}
          />
        )}
        {[turnId, replyId].map((anchor) => {
          if (!anchor) return null;
          const thread = asideByAnchor.get(anchor);
          if (!thread?.aside) return null;
          const bundle = asideBundle(thread);
          const { topicPreview, latestPreview, turnCount } = thread.aside;
          const topic =
            topicPreview || (!thread.hasMore && asideTopic(thread.messages)) || latestPreview;
          return (
            <TurnExcerpt
              key={thread.id}
              author={
                <>
                  <AsideAvatars agents={thread.agents} />
                  <b>Aside</b>
                  {turnCount > 0 && (
                    <span className="clip turn-count">
                      {turnCount} {turnCount === 1 ? "turn" : "turns"}
                    </span>
                  )}
                </>
              }
              timestamp={thread.lastMessageAt}
              text={topic ? replyPreview(topic, topic) : "Open aside"}
              onJump={() => go(anchor, thread.id)}
              quoteIcon={bundle.icon}
              quoteLabel={bundle.sources.length ? bundle.label : undefined}
              onQuote={() => {
                hide();
                onQuoteAside(thread, bundle.sources);
              }}
            />
          );
        })}
      </>
    );
  };
  const turnIds = () => [...prefix.map((t) => t.inputId), ...inputs.map((m) => m.id)];
  if (phone && (count >= 4 || hasMore))
    return (
      <Suspense fallback={null}>
        <MobileTimeMachine
          scroller={scroller}
          ready={!pendingJump && count >= 4 && (!hasMore || history !== undefined)}
          historyFraction={prefix.length / Math.max(1, count)}
          turns={turnIds}
          readingTurn={readingTurn}
          preview={preview}
          go={go}
        />
      </Suspense>
    );
  if (count < 4) return null;
  const card = hover && preview(hover.id);
  return (
    <nav
      className="time-machine"
      aria-label="Time machine"
      onPointerEnter={() => clearTimeout(delay.current)}
      onPointerLeave={() => {
        clearTimeout(delay.current);
        delay.current = setTimeout(hide, 140);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) hide();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") hide();
      }}
    >
      <div
        className="turn-ticks"
        ref={ticks}
        onWheel={hide}
        onPointerOver={(e) => show(e.target)}
        onFocus={(e) => show(e.target, true)}
        onClick={(e) => {
          if (e.target instanceof HTMLButtonElement) go(e.target.value);
        }}
        onKeyDown={(e) => {
          if (!(e.target instanceof HTMLButtonElement)) return;
          const next =
            e.key === "ArrowUp"
              ? e.target.previousElementSibling
              : e.key === "ArrowDown"
                ? e.target.nextElementSibling
                : null;
          if (next instanceof HTMLElement) {
            e.preventDefault();
            next.focus();
          }
        }}
      >
        <TurnTicks ids={turnIds()} active={active} />
      </div>
      {hover && card && (
        <div
          className="turn-preview"
          key={hover.id}
          style={{
            top: hover.y,
            transform: `translateY(clamp(${8 - hover.center}px, -50%, calc(100dvh - ${hover.center + 8}px - 100%)))`,
          }}
        >
          {card}
        </div>
      )}
    </nav>
  );
}

function TurnExcerpt({
  author,
  timestamp,
  text,
  reply,
  quoteIcon = "quote",
  onJump,
  quoteLabel,
  onQuote,
}: {
  author: ReactNode;
  timestamp?: number;
  text?: string;
  reply?: boolean;
  quoteIcon?: "quote" | "quoteAll";
  onJump: () => void;
  quoteLabel?: string;
  onQuote?: () => void;
}) {
  return (
    <div className="turn-excerpt">
      <button type="button" className="turn-jump" onClick={onJump}>
        <span className="turn-byline">
          {author}
          {timestamp != null && <time>{formatMessageTime(timestamp)}</time>}
        </span>
        {text && <span className={reply ? "turn-copy turn-reply" : "turn-copy"}>{text}</span>}
      </button>
      {quoteLabel && (
        <button
          type="button"
          className="btn-inline icon-btn"
          aria-label={quoteLabel}
          title={quoteLabel}
          disabled={!onQuote}
          onClick={onQuote}
          {...telemetryTarget("chat.quote")}
        >
          <Icon name={quoteIcon} />
        </button>
      )}
    </div>
  );
}

// Stream deltas and moving across the arc must not reconcile the entire history.
const TurnTicks = memo(
  function TurnTicks({ ids, active }: { ids: string[]; active?: string }) {
    return ids.map((id, i) => (
      <button
        key={id}
        value={id}
        aria-label={`Jump to turn ${i + 1}`}
        aria-current={active === id}
        tabIndex={active === id ? 0 : -1}
      />
    ));
  },
  (a, b) =>
    a.active === b.active &&
    a.ids.length === b.ids.length &&
    a.ids.every((id, i) => id === b.ids[i]),
);
