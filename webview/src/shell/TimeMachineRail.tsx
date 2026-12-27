import {
  memo,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { agentPreview, userPreview } from "../../../shared/reply-preview";
import { isTurnInput, transcriptTurns } from "../../../shared/turns";
import type { TurnDescriptor } from "../../../shared/ws-protocol";
import type { Message, Workspace } from "../domain/client";
import { useConnectionStatus, useServerClient } from "../state/serverContext";
import { formatMessageTime } from "../ui/format";
import { Icon } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";
import { rememberReadingPosition } from "../viewport/readingAnchor";
import type { TranscriptReader } from "../viewport/transcriptReader";
import { AgentAvatar } from "../workspace/avatar";
import "./time-machine.css";

interface RailProps {
  workspace: Workspace;
  asideByAnchor: Map<string, Workspace>;
  scroller: RefObject<HTMLDivElement | null>;
  startJump: TranscriptReader["startJump"];
  onQuote: (message: Message) => void;
}

export function TimeMachineRail(props: RailProps) {
  const { scroller, workspace } = props;
  const [fits, setFits] = useState(false);
  useLayoutEffect(() => {
    const lane = scroller.current?.parentElement;
    const column = lane?.parentElement;
    if (!lane || !column || typeof ResizeObserver === "undefined") return;
    const measure = () =>
      setFits(
        window.innerWidth > 768 &&
          window.innerHeight > 500 &&
          column.getBoundingClientRect().right - lane.getBoundingClientRect().right >= 36,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    observer.observe(lane);
    return () => observer.disconnect();
  }, [scroller]);
  return fits && workspace.messagesLoaded ? <TurnRail {...props} /> : null;
}

function TurnRail({ workspace, scroller, asideByAnchor, startJump, onQuote }: RailProps) {
  const { id, messages, hasMore, messagesEpoch } = workspace;
  const { connected, snapshotReady, connectionEpoch } = useConnectionStatus();
  const client = useServerClient();
  const [history, setHistory] = useState<TurnDescriptor[]>([]);
  useEffect(() => {
    setHistory([]);
    if (hasMore && connected && snapshotReady && messagesEpoch === connectionEpoch)
      return client.listTurns(id, setHistory);
  }, [client, id, hasMore, connected, snapshotReady, messagesEpoch, connectionEpoch]);

  const { inputs, replies } = useMemo(() => transcriptTurns(messages), [messages]);
  // Loaded rows are a contiguous suffix. They own the live tail even if a
  // send, retry or cancellation raced the snapshot. Clean only the open card.
  const firstInputId = inputs[0]?.id;
  const prefix = useMemo(() => {
    if (!hasMore) return [];
    if (!firstInputId) return history;
    const first = history.findIndex((turn) => turn.inputId === firstInputId);
    return first < 0 ? [] : history.slice(0, first);
  }, [history, hasMore, firstInputId]);
  const count = prefix.length + inputs.length;
  const [active, setActive] = useState<string>();
  const [hover, setHover] = useState<{ id: string; y: number }>();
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
      setHover({
        id: inputId,
        y: rect.top + rect.height / 2 - ticks.current.getBoundingClientRect().top,
      });
    };
    if (immediate || hover) open();
    else delay.current = setTimeout(open, 140);
  };

  const sync = useEffectEvent(() => {
    const host = scroller.current;
    if (!host) return;
    if (host.scrollHeight - host.clientHeight - host.scrollTop < 2) {
      setActive(inputs.at(-1)?.id ?? prefix.at(-1)?.inputId);
      return;
    }
    const position = rememberReadingPosition(host, false);
    if (position.following || !position.id) return;
    const rowId = position.id.slice(4);
    const first = messages.findIndex((m) => m.id === rowId);
    for (let i = first; i >= 0; i--) {
      const m = messages[i];
      if (m.replyTo || isTurnInput(m, messages[i + 1])) {
        setActive(m.replyTo ?? m.id);
        return;
      }
    }
    setActive(prefix.at(-1)?.inputId ?? firstInputId);
  });
  useLayoutEffect(() => {
    const host = scroller.current;
    if (!host || count < 4) return;
    sync();
    host.addEventListener("scroll", sync);
    return () => host.removeEventListener("scroll", sync);
  }, [scroller, firstInputId, count]);
  useLayoutEffect(() => {
    const list = ticks.current;
    const current = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (list && current && !list.matches(":hover, :focus-within"))
      list.scrollTop = current.offsetTop - list.clientHeight / 2;
  }, [active, count]);

  if (count < 4) return null;
  const input = hover && inputs.find((m) => m.id === hover.id);
  const remote = hover && prefix.find((turn) => turn.inputId === hover.id);
  const reply = hover && replies.get(hover.id);
  const replyId = reply?.id ?? remote?.replyId;
  const agent = workspace.agents.find((a) => a.id === (reply?.agentId ?? remote?.agentId));
  const aside = hover && (asideByAnchor.get(hover.id) ?? (replyId && asideByAnchor.get(replyId)));
  const go = (msgId: string, asideId?: string) => {
    hide();
    startJump(id, msgId, false, { asideId, turn: {} });
  };
  const quote = (msgId: string, loaded?: Message) => {
    hide();
    if (loaded) onQuote(loaded);
    else startJump(id, msgId, false, { turn: { quote: onQuote } });
  };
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
        <TurnTicks
          ids={[...prefix.map((t) => t.inputId), ...inputs.map((m) => m.id)]}
          active={active}
        />
      </div>
      {hover && (input || remote) && (
        <div className="turn-preview" style={{ top: hover.y }}>
          <button className="turn-excerpt" onClick={() => go(hover.id)}>
            <span>
              <b className="clip">{input?.from?.name ?? remote?.senderName ?? "You"}</b>
              <time>{formatMessageTime(input?.timestamp ?? remote!.timestamp)}</time>
            </span>
            <span>{input ? userPreview(input) : remote?.userPreview}</span>
          </button>
          {replyId && (
            <button className="turn-excerpt" onClick={() => go(replyId)}>
              <span>
                {agent && <AgentAvatar agent={agent} size={16} inline />}
                <b className="clip">{agent?.name ?? "Agent"}</b>
              </span>
              <span>{reply ? agentPreview(reply) : remote?.agentPreview}</span>
            </button>
          )}
          <div className="turn-actions">
            {aside && (
              <button
                className="btn-inline"
                onClick={() => go(aside.aside!.anchorMessageId, aside.id)}
              >
                <Icon name="aside" />
                Aside
              </button>
            )}
            <button
              className="btn-inline"
              aria-label="Quote prompt"
              title="Quote prompt"
              {...telemetryTarget("chat.quote")}
              onClick={() => quote(hover.id, input)}
            >
              <Icon name="quote" />
              Prompt
            </button>
            {replyId && (
              <button
                className="btn-inline"
                aria-label="Quote reply"
                title="Quote reply"
                {...telemetryTarget("chat.quote")}
                disabled={reply?.status === "streaming"}
                onClick={() => quote(replyId, reply)}
              >
                <Icon name="quote" />
                Reply
              </button>
            )}
          </div>
        </div>
      )}
    </nav>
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
