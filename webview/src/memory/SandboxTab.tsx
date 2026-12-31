import { useState } from "react";
import type { RetrievalMode, RetrievalSandboxResponse } from "../../../shared/memory";
import { Icon } from "../ui/Icon";
import { runSandboxSearch } from "./api";
import { BrowserNote, ErrorBanner, SectionHeader, humanCategoryLabel } from "./primitives";

export interface SandboxTabProps {
  defaultBudgetChars: number;
  defaultMaxCards: number;
}

export function SandboxTab({ defaultBudgetChars, defaultMaxCards }: SandboxTabProps) {
  const [lastTurn, setLastTurn] = useState("");
  const [recentText, setRecentText] = useState("");
  const [mode, setMode] = useState<RetrievalMode>("auto");
  const [budgetChars, setBudgetChars] = useState(defaultBudgetChars);
  const [maxCards, setMaxCards] = useState(defaultMaxCards);

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RetrievalSandboxResponse | null>(null);
  const [expandedPromptId, setExpandedPromptId] = useState<string | null>(null);

  const execute = async () => {
    if (!lastTurn.trim()) return;
    setRunning(true);
    setError(null);
    setExpandedPromptId(null);
    try {
      const recentTurns = recentText
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await runSandboxSearch({
        lastUserTurn: lastTurn.trim(),
        ...(recentTurns.length ? { recentTurns } : {}),
        mode,
        budgetChars,
        maxCards,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Retrieval sandbox failed.");
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="mem-tab-stack">
      <section className="mem-surface">
        <SectionHeader title="Test retrieval" />
        <label className="mem-field">
          <span className="mem-field-label">Latest user turn</span>
          <input
            type="text"
            className="mem-input"
            value={lastTurn}
            onChange={(e) => setLastTurn(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void execute();
            }}
            placeholder="e.g. 短句 or 我只允许一段，不超过6句话。"
          />
        </label>

        <label className="mem-field">
          <span className="mem-field-label">
            Recent conversation turns (optional, one per line)
          </span>
          <textarea
            className="mem-textarea"
            rows={2}
            value={recentText}
            onChange={(e) => setRecentText(e.target.value)}
            placeholder="Add earlier messages…"
          />
        </label>

        <div className="mem-sandbox-controls">
          <label className="mem-field mem-field-compact">
            <span className="mem-field-label">Mode</span>
            <select
              className="mem-select"
              value={mode}
              onChange={(e) => setMode(e.target.value as RetrievalMode)}
            >
              <option value="auto">Auto (Hybrid)</option>
              <option value="fts">Offline text only</option>
              <option value="vector">Vector only</option>
            </select>
          </label>
          <label className="mem-field mem-field-compact">
            <span className="mem-field-label">Char budget</span>
            <input
              type="number"
              className="mem-input tnum"
              min={200}
              max={32000}
              step={200}
              value={budgetChars}
              onChange={(e) => setBudgetChars(Math.max(200, Number(e.target.value) || 2400))}
            />
          </label>
          <label className="mem-field mem-field-compact">
            <span className="mem-field-label">Max cards</span>
            <input
              type="number"
              className="mem-input tnum"
              min={1}
              max={30}
              value={maxCards}
              onChange={(e) => setMaxCards(Math.max(1, Math.min(30, Number(e.target.value) || 6)))}
            />
          </label>
          <button
            type="button"
            className="btn-primary mem-btn-sm mem-run-btn"
            disabled={running || !lastTurn.trim()}
            onClick={() => void execute()}
          >
            {running ? "Searching…" : "Run"}
          </button>
        </div>
      </section>

      {error && <ErrorBanner message={error} />}

      {result && (
        <section className="mem-surface">
          <SectionHeader title="Results" />
          <div className="mem-sandbox-meta tnum">
            <span className="mem-pill">
              {result.meta.effectiveMode === "hybrid"
                ? "Hybrid"
                : result.meta.effectiveMode === "vector"
                  ? "Vector"
                  : "Offline text"}
            </span>
            <span>
              {result.hits.length} {result.hits.length === 1 ? "card" : "cards"}
            </span>
            <span>
              {result.meta.usedChars.toLocaleString()} / {result.meta.budgetChars.toLocaleString()}{" "}
              chars
            </span>
            <span>{result.meta.durationMs.toFixed(1)} ms</span>
          </div>

          {result.meta.fallbackReason && (
            <p className="mem-footnote">{result.meta.fallbackReason}</p>
          )}

          {result.hits.length === 0 ? (
            <BrowserNote role="status">
              {result.meta.suppressedByThreshold
                ? "No memories recalled — query stayed below the relevance threshold."
                : "No matching active memories found for this query."}
            </BrowserNote>
          ) : (
            <div className="mem-hit-list">
              {result.hits.map((hit, idx) => {
                const pct = Math.min(100, Math.round(hit.finalScore * 100));
                const showPrompt = expandedPromptId === hit.card.id;
                return (
                  <article key={hit.card.id} className="mem-hit-card">
                    <div className="mem-hit-head">
                      <span className="mem-hit-rank tnum">#{idx + 1}</span>
                      {hit.card.title && <span className="mem-card-title">{hit.card.title}</span>}
                      <span className="mem-pill">{humanCategoryLabel(hit.card.category)}</span>
                      <span className="mem-hit-score tnum">{hit.finalScore.toFixed(3)}</span>
                    </div>

                    <div className="mem-score-bar" aria-hidden="true">
                      <span style={{ width: `${pct}%` }} />
                    </div>

                    <p className="mem-hit-body">{hit.card.content}</p>

                    <div className="mem-breakdown tnum">
                      <span>Text {hit.ftsScore.toFixed(2)}</span>
                      <span>
                        Semantic {hit.vectorScore !== null ? hit.vectorScore.toFixed(2) : "—"}
                      </span>
                      {hit.recencyBoost > 0 && <span>Recency +{hit.recencyBoost.toFixed(3)}</span>}
                      {hit.mmrPenalty > 0 && <span>Diversity -{hit.mmrPenalty.toFixed(3)}</span>}
                      <span>{hit.renderedChars} chars</span>
                      {hit.matchedViews.map((v) => (
                        <span key={v} className="mem-pill">
                          {v === "last_user_turn" ? "Latest turn" : "Recent turns"}
                        </span>
                      ))}
                    </div>

                    {hit.matchedTerms.length > 0 && (
                      <div className="mem-terms-row">
                        {hit.matchedTerms.slice(0, 8).map((term) => (
                          <span key={term} className="mem-term-tag">
                            {term}
                          </span>
                        ))}
                      </div>
                    )}

                    <button
                      type="button"
                      className="btn-quiet mem-disclosure"
                      aria-expanded={showPrompt}
                      onClick={() =>
                        setExpandedPromptId((cur) => (cur === hit.card.id ? null : hit.card.id))
                      }
                    >
                      <Icon name={showPrompt ? "chevronDown" : "chevron"} />
                      <span>Prompt preview</span>
                    </button>
                    {showPrompt && <pre className="mem-prompt-preview">{hit.renderedText}</pre>}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      <section className="mem-surface">
        <SectionHeader title="Background Consolidation (Sleep)" />
        <p className="mem-muted">Automatic consolidation is not enabled.</p>
      </section>
    </div>
  );
}
