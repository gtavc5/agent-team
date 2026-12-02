import { useId, useState } from "react";
import type { AgentInfo, ScheduleCreateResult } from "../state/useServer";
import { DialogFrame } from "../workspace/DialogFrame";
import { localOccurrences, schedulePreset, utcOffset, type ScheduleTime } from "./scheduleTime";

export function ScheduleDialog({
  agents,
  defaultAgentId,
  connected,
  onCreate,
  onClose,
}: {
  agents: AgentInfo[];
  defaultAgentId: string;
  connected: boolean;
  onCreate: (text: string, runAt: number, agentId: string) => Promise<ScheduleCreateResult>;
  onClose: () => void;
}) {
  const errorId = useId();
  const [text, setText] = useState("");
  const [when, setWhen] = useState(() => schedulePreset("default"));
  const [agentId, setAgentId] = useState(defaultAgentId);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targetExists = agents.some((agent) => agent.id === agentId);
  const choices = when.pinned === undefined ? localOccurrences(when.wall) : [when.pinned];
  const runAt = choices.length === 1 ? choices[0] : when.occurrence;
  const offset = runAt === undefined ? choices.map(utcOffset).join(" / ") : utcOffset(runAt);
  const selectTime = (value: ScheduleTime) => {
    setWhen(value);
    if (!uncertain) setError(null);
  };

  const submit = async () => {
    if (!connected || pending || uncertain || !targetExists) return;
    if (!choices.length) {
      setError("Choose a valid local time. This time does not exist on the selected date.");
      return;
    }
    if (runAt === undefined) {
      setError("This local time occurs twice. Choose the first or second occurrence.");
      return;
    }
    if (!text.trim() || runAt <= Date.now()) {
      setError("Enter a message and choose a date and time in the future.");
      return;
    }
    setError(null);
    setPending(true);
    const result = await onCreate(text.trim(), runAt, agentId);
    setPending(false);
    if (result.kind === "created") onClose();
    else if (result.kind === "unknown") {
      setUncertain(true);
      setError("Could not confirm scheduling. Check scheduled messages before trying again.");
    } else setError(result.message);
  };

  return (
    <DialogFrame
      title="Schedule a message"
      className="schedule-dialog"
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="dialog-field">
        Message
        <textarea
          data-dialog-focus
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          required
        />
      </label>
      <div className="dialog-field">
        <label htmlFor={`${errorId}-time`}>Local time {offset && <span>({offset})</span>}</label>
        <input
          id={`${errorId}-time`}
          type="datetime-local"
          value={when.wall}
          onChange={(e) => selectTime({ wall: e.target.value })}
          required
        />
        {choices.length > 1 && (
          <div className="schedule-time-options" role="radiogroup" aria-label="Time occurrence">
            {choices.map((instant, i) => (
              <label key={instant}>
                <input
                  type="radio"
                  name={`${errorId}-occurrence`}
                  checked={when.occurrence === instant}
                  onChange={() => selectTime({ wall: when.wall, occurrence: instant })}
                />
                {i === 0 ? "First" : "Second"} ({utcOffset(instant)})
              </label>
            ))}
          </div>
        )}
        <div className="schedule-time-options">
          <button
            type="button"
            className="btn-inline"
            onClick={() => selectTime(schedulePreset("hour"))}
          >
            In 1 hour
          </button>
          <button
            type="button"
            className="btn-inline"
            onClick={() => selectTime(schedulePreset("tomorrow"))}
          >
            Tomorrow at 9
          </button>
        </div>
      </div>
      {(agents.length > 1 || !targetExists) && (
        <label className="dialog-field">
          Agent
          <select
            value={targetExists ? agentId : ""}
            onChange={(e) => setAgentId(e.target.value)}
            required
          >
            {!targetExists && <option value="">Choose an agent</option>}
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && (
        <p id={errorId} role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
        <button
          type="submit"
          className="btn-primary"
          aria-busy={pending || undefined}
          aria-describedby={error ? errorId : undefined}
          disabled={!connected || pending || uncertain || !targetExists}
        >
          {pending ? "Scheduling…" : "Schedule message"}
        </button>
      </div>
    </DialogFrame>
  );
}
