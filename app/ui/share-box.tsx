'use client';

import { useState } from 'react';
import Image from 'next/image';
import { cardFunnelPath, previewCardPath, stableCardPath } from '../../lib/card-cache';

export function ShareBox({ username, updatedAt, publicOrigin }: { username: string; updatedAt: string; publicOrigin?: string }) {
  const [theme, updateTheme] = useState<'dark' | 'light'>('dark');
  const [copied, setCopied] = useState('');
  const [manualCopy, setManualCopy] = useState('');
  function setTheme(value: 'dark' | 'light') {
    updateTheme(value);
    setCopied('');
    setManualCopy('');
  }
  const card = stableCardPath(username, theme);
  const previewCard = previewCardPath(username, theme, updatedAt);
  const funnel = cardFunnelPath(username);
  const markdown = `[![tokpop.dev](${card})](${funnel})`;
  async function copy(value: string, label: string) {
    const origin = publicOrigin ?? window.location.origin;
    const absolute = value.replaceAll('](/', `](${origin}/`).replaceAll('src="/', `src="${origin}/`).replaceAll('href="/', `href="${origin}/`);
    setCopied('');
    try {
      await navigator.clipboard.writeText(absolute);
      setManualCopy('');
      setCopied(label);
    } catch {
      setManualCopy(absolute);
    }
  }
  return <section className="share-box" id="share">
    <div><p className="eyebrow">Your build drop</p><h2>This belongs in your README.</h2><p>Pick a flavor and copy the card. New syncs update the stats on the same banner.</p></div>
    <div className="share-controls"><div className="provider-toggle" aria-label="Card color"><button type="button" aria-pressed={theme === 'dark'} className={theme === 'dark' ? 'active' : ''} onClick={() => setTheme('dark')}>Hyper</button><button type="button" aria-pressed={theme === 'light'} className={theme === 'light' ? 'active' : ''} onClick={() => setTheme('light')}>Fresh</button></div><div className="copy-actions"><button type="button" className="primary-button" onClick={() => copy(markdown, 'markdown')}>{copied === 'markdown' ? 'Copied ✓' : 'Copy my card'}</button></div></div>
    <Image className="readme-card" src={previewCard} width={640} height={252} unoptimized alt={`${username}'s AI build card`}/>
    <p className="share-box-hint">Paste it into your GitHub profile README. The card stays live; clicking it opens a make-your-own flow inspired by you.</p>
    {manualCopy ? <div><p role="status">Your browser could not copy automatically. Select and copy the text below.</p><label className="share-manual-copy">Copy this text<textarea readOnly value={manualCopy} onFocus={event => event.currentTarget.select()} rows={4}/></label></div> : copied ? <p role="status">Copied. Paste it into your README.</p> : null}
    <details className="asset-drawer"><summary>Other formats</summary><div className="asset-links"><button type="button" onClick={() => copy(`<a href="${funnel}"><img src="${card}" alt="${username}'s AI build card · click to make yours" /></a>`, 'html')}>{copied === 'html' ? 'HTML copied ✓' : 'Copy HTML'}</button><a href={`${card}&format=badge&v=${encodeURIComponent(updatedAt)}`}>Tiny badge</a><a href={`${card}&format=og&v=${encodeURIComponent(updatedAt)}`}>Social card</a><a href={`${card}&format=square&v=${encodeURIComponent(updatedAt)}`}>Square</a><a href={`${card}&format=story&v=${encodeURIComponent(updatedAt)}`}>Story</a></div></details>
  </section>;
}
