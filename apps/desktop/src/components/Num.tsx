import { useEffect, useRef, useState } from "react";

const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/**
 * A number that eases to its new value over `ms` (ease-out) instead of jumping: counts, usage.
 * Under reduced motion, the first time (or the first value after a 0 placeholder) and under the
 * test runner, it is simply the value.
 */
export function useTween(value: number, ms = 420): number {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  // The first value that isn't the 0 placeholder (data loading) shows at once.
  const settled = useRef(value !== 0);
  useEffect(() => {
    const start = from.current;
    const first = !settled.current;
    if (value !== 0) settled.current = true;
    if (start === value || first || reduced() || import.meta.env?.MODE === "test" || typeof requestAnimationFrame === "undefined") {
      from.current = value;
      setShown(value);
      return;
    }
    const t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms);
      const eased = 1 - (1 - k) ** 3;
      const v = start + (value - start) * eased;
      from.current = v;
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, ms]);
  return shown;
}

/** A tweened integer, formatted. */
export function Num({ value, format = (n: number) => String(n) }: { value: number; format?: (n: number) => string }) {
  return <>{format(Math.round(useTween(value)))}</>;
}
