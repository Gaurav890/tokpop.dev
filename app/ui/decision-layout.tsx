import type { ReactNode } from 'react';
import Link from './native-link';
import './decision.css';
export function DecisionLayout({ children }: { children: ReactNode }) {
  return (
    <div className="dec-site">
      <header>
        <Link href="/" className="brand-mark">
          tokpop.dev
        </Link>
        <nav aria-label="Decision navigation">
          <Link href="/resolve">Resolve</Link>
          <Link href="/evidence">Evidence</Link>
          <Link href="/integrations/agents">Integrations</Link>
          <Link href="/card">My card</Link>
        </nav>
        <Link href="/api/auth/github/start" className="dec-sign">
          Sign in
        </Link>
      </header>
      <main>{children}</main>
    </div>
  );
}
