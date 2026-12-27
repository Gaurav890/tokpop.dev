import type { ReactNode } from 'react';
import type { PublicProfile } from '../../lib/demo-profile';
import Link from './native-link';

export function ActivityLayout({ profile, children }: { profile: PublicProfile; children: ReactNode }) {
  return (
    <main className="shell">
      <aside className="sidebar">
        <a className="brand" href="#top" aria-label="tokpop.dev home">
          <span className="brand-mark">tokpop.dev</span>
          <span>tokpop.dev</span>
        </a>

        <nav className="nav" aria-label="Primary navigation">
          <Link className="nav-link active" href="/dashboard"><span>⌁</span>Overview</Link>
          <a className="nav-link" href="#activity"><span>⌗</span>Activity</a>
          <Link className="nav-link" href="/connections"><span>↗</span>Sources</Link>
          <Link className="nav-link" href={profile.publicEnabled ? `/u/${profile.username}` : '/settings/privacy'}><span>◎</span>Public profile</Link>
          <Link className="nav-link" href="/leaderboard"><span>♜</span>Leaderboard</Link>
        </nav>

        <div className="sidebar-foot">
          <div className="privacy-pill"><span className="pulse" />Private by default</div>
          <Link className="profile-chip" href="/settings/privacy">
            <span className="avatar">GH</span>
            <span><strong>{profile.username}</strong><small>GitHub verified</small></span>
            <span className="chevron">›</span>
          </Link>
        </div>
      </aside>

      <section className="workspace" id="top">
        {children}
      </section>
    </main>
  );
}
