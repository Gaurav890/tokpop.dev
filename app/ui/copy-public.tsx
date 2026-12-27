'use client';
import { useState } from 'react';
export function CopyPublic({ value, label, url = false }: { value: string; label: string; url?: boolean }) {
  const [state, setState] = useState('');
  return (
    <span>
      <button
        type="button"
        onClick={async () => {
          const text = url ? new URL(value, window.location.origin).href : value;
          try {
            await navigator.clipboard.writeText(text);
            setState('Copied.');
          } catch {
            setState(text);
          }
        }}
      >
        {label}
      </button>{' '}
      <span role="status">{state}</span>
    </span>
  );
}
