import { useCallback, useEffect, useState, type RefObject } from 'react';
import { useQuery, type QueryKey } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiGet } from './api';

export interface PollingResourceOptions {
  enabled?: boolean;
  refetchInterval?: number | false;
  staleTime?: number;
  retry?: boolean | number;
}

export function usePollingResource<T = Record<string, unknown>>(queryKey: QueryKey, url: string, opts: PollingResourceOptions = {}) {
  return useQuery({ queryKey, queryFn: () => apiGet<T>(url), ...opts });
}

export function useApiAction() {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const run = useCallback(
    async <T,>(
      fn: () => Promise<T>,
      opts?: { key?: string; success?: string | ((res: T) => string | undefined | null); onSuccess?: (res: T) => void },
    ): Promise<T | undefined> => {
      const k = opts?.key || '__default__';
      setBusyKey(k);
      try {
        const res = await fn();
        const msg = typeof opts?.success === 'function' ? opts.success(res) : opts?.success;
        if (msg) toast.success(msg);
        opts?.onSuccess?.(res);
        return res;
      } catch (err) {
        toast.error(String((err as Error)?.message || err));
        return undefined;
      } finally {
        setBusyKey((cur) => (cur === k ? null : cur));
      }
    },
    [],
  );
  return { busy: busyKey !== null, busyKey, run };
}

export function useEscapeKey(active: boolean, onEscape: () => void) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onEscape();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, onEscape]);
}

export function useElementSize(ref: RefObject<HTMLElement | null>, initial = { w: 520, h: 260 }) {
  const [box, setBox] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 40) setBox({ w: Math.round(r.width), h: Math.round(r.height) });
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return box;
}

export const stopAnd = (fn: () => void) => (e: { stopPropagation: () => void }) => {
  e.stopPropagation();
  fn();
};

export const preventAnd = (fn: () => void) => (e: { preventDefault: () => void }) => {
  e.preventDefault();
  fn();
};
