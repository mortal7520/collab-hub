import { useEffect, useRef, useState } from 'react';

export function AnimatedNumber({ value, suffix = '' }: { value: number | string; suffix?: string }) {
  const numVal = typeof value === 'number' ? value : Number(value);
  const isNum = Number.isFinite(numVal);
  const [display, setDisplay] = useState<number>(isNum ? numVal : 0);
  const prevRef = useRef<number>(isNum ? numVal : 0);

  useEffect(() => {
    if (!isNum) return;
    const from = prevRef.current;
    const to = numVal;
    prevRef.current = to;
    if (from === to) return;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setDisplay(to);
      return;
    }
    const start = performance.now();
    const duration = 160;
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(Math.round(from + (to - from) * eased));
      if (t < 1) raf = requestAnimationFrame(tick);
      else setDisplay(to);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isNum, numVal]);

  if (!isNum) return <span className="tabular">{String(value)}{suffix}</span>;
  return <span className="tabular">{display.toLocaleString()}{suffix}</span>;
}
