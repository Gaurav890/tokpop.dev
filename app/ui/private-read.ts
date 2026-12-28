'use client';
import { useEffect, useState } from 'react';
export function usePrivateRead<T>(url: string) {
  const [state, set] = useState<{ data: T | null; message: string }>({
    data: null,
    message: 'Checking access…',
  });
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true,
      controller: AbortController | undefined;
    function clear() {
      controller?.abort();
      if (active) set({ data: null, message: 'Checking access…' });
    }
    async function read() {
      controller?.abort();
      if (document.hidden) {
        clear();
        return;
      }
      const c = (controller = new AbortController());
      try {
        const r = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal: c.signal });
        if (!r.ok) throw Error();
        const data = (await r.json()) as T;
        if (active && !c.signal.aborted) set({ data, message: '' });
      } catch {
        if (active && !c.signal.aborted)
          set({ data: null, message: 'This view is unavailable. Check your sign-in and workspace access.' });
      }
    }
    clear();
    void read();
    const timer = window.setInterval(read, 15000);
    document.addEventListener('visibilitychange', read);
    window.addEventListener('pagehide', clear);
    window.addEventListener('pageshow', read);
    return () => {
      active = false;
      controller?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('pageshow', read);
    };
  }, [url, revision]);
  return {
    ...state,
    refresh: () => {
      set({ data: null, message: 'Checking access…' });
      refresh((n) => n + 1);
    },
  };
}
