import { drizzle } from 'drizzle-orm/node-postgres';
import { getDatabase } from './client';
import * as schema from './schema';

import * as tenants from './tenant-schema';

import * as evidence from './evidence-schema';
import * as policies from './policy-schema';
import * as installations from './installation-schema';
import * as metering from './run-schema';

export function getDb() {
  return drizzle(getDatabase().driver(), { schema: { ...schema, ...tenants, ...evidence, ...policies, ...installations, ...metering } });
}
