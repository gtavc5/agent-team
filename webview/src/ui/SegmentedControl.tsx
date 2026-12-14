import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
}

/** Only contiguous selections can share a thumb. Disjoint selections keep per-button fills. */
export function SegmentedControl<T extends string>({
  label,
  value,
  values,
  options,
  onChange,
  className,
}: {
  label: string;
  options: readonly SegmentedOption<T>[];
  onChange: (next: T) => void;
  className?: string;
} & ({ value: T; values?: never } | { value?: never; values: readonly T[] })) {
  const groupRef = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ left: number; width: number; animate: boolean } | null>(
    null,
  );
  const hasMeasured = useRef(false);

  const measure = useCallback((animate: boolean) => {
    const group = groupRef.current;
    const active = Array.from(
      group?.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]') ?? [],
    );
    const first = active[0];
    const last = active.at(-1);
    if (
      !first?.offsetWidth ||
      !last ||
      active.slice(1).some((button, index) => active[index].nextElementSibling !== button)
    ) {
      setThumb(null);
      return;
    }
    const left = first.offsetLeft;
    const width = last.offsetLeft + last.offsetWidth - left;
    setThumb((prev) =>
      prev && prev.left === left && prev.width === width ? prev : { left, width, animate },
    );
    hasMeasured.current = true;
  }, []);

  useLayoutEffect(() => {
    measure(hasMeasured.current);
  }, [value, values, options, measure]);

  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(group);
    // Labels can change size within a fixed-width, scrollable selector.
    for (const button of group.querySelectorAll("button"))
      ro.observe(button, { box: "border-box" });
    return () => ro.disconnect();
  }, [measure, options]);

  return (
    <div
      ref={groupRef}
      className={`segmented${thumb ? " has-thumb" : ""}${className ? ` ${className}` : ""}`}
      role="group"
      aria-label={label}
    >
      {thumb && (
        <span
          className="segmented-thumb"
          aria-hidden="true"
          style={{
            transform: `translateX(${thumb.left}px)`,
            width: thumb.width,
            ...(thumb.animate ? {} : { transition: "none" }),
          }}
        />
      )}
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          title={opt.title}
          aria-pressed={values?.includes(opt.value) ?? value === opt.value}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
