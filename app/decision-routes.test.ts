import { expect, it } from 'vitest';
import CardHome from './ui/card-home';
import Card from './card/page';
import Resolve from './resolve/page';
import Evidence from './evidence/[[...cell]]/page';
import Agents from './integrations/agents/page';
import GitHub from './integrations/github/page';
import Organization from './org/[org]/[[...section]]/page';

it('serves the existing homepage at the stable card entry', () => expect(Card).toBe(CardHome));

it.each([Resolve, Evidence, Agents, GitHub, Organization])(
  'returns a generic 404 for disabled decision routes',
  (page) => {
    expect(page).toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
  },
);
