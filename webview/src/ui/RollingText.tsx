import { useLayoutEffect, useState } from "react";
import { useMedia } from "./useMedia";

const ROLL_MS = 320;

export function RollingText({ value }: { value: string }) {
  const reduced = useMedia("(prefers-reduced-motion: reduce)");
  const [reel, setReel] = useState({ value, rolling: false });
  if (reel.value !== value) {
    setReel({ value, rolling: !reduced && /\d/.test(value) });
  } else if (reduced && reel.rolling) {
    setReel({ value, rolling: false });
  }

  const { rolling } = reel;
  useLayoutEffect(() => {
    if (!rolling) return;
    const timer = setTimeout(() => setReel({ value, rolling: false }), ROLL_MS);
    return () => clearTimeout(timer);
  }, [value, rolling]);

  // The real value remains the only selectable and accessible text, even during a roll.
  return (
    <span className={`rolling-text${rolling ? " is-rolling" : ""}`}>
      <span className="rolling-text-value">{value}</span>
      {rolling && (
        <span key={value} className="rolling-text-overlay" aria-hidden="true">
          {Array.from(value, (char, index) => {
            if (!/\d/.test(char)) return <span key={index}>{char === " " ? "\u00a0" : char}</span>;
            const digit = Number(char);
            return (
              <span className="rolling-text-column" key={index}>
                <span
                  className="rolling-text-stack"
                  style={{ animationDelay: `${Math.min(70, index * 16)}ms` }}
                >
                  {[7, 8, 9, 10].map((offset) => (
                    <span key={offset}>{(digit + offset) % 10}</span>
                  ))}
                </span>
              </span>
            );
          })}
        </span>
      )}
    </span>
  );
}
