import { useId, useState } from "react";
import type { AgentInfo, ScheduleCreateResult } from "../state/useServer";
import { DialogFrame } from "../workspace/DialogFrame";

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
  const [when, setWhen] = useState("");
  const [agentId, setAgentId] = useState(defaultAgentId);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targetExists = agents.some((agent) => agent.id === agentId);

  const submit = async () => {
    if (!connected || pending || uncertain || !targetExists) return;
    const runAt = new Date(when).getTime();
    if (!text.trim() || !Number.isFinite(runAt) || runAt <= Date.now()) {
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
      <label className="dialog-field">
        Date and time (local)
        <input
          type="datetime-local"
          value={when}
          onChange={(e) => setWhen(e.target.value)}
          required
        />
      </label>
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
