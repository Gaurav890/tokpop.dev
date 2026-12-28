import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  out: './drizzle',
  schema: ['./db/schema.ts', './db/tenant-schema.ts', './db/evidence-schema.ts', './db/policy-schema.ts', './db/installation-schema.ts', './db/run-schema.ts', './db/decision-schema.ts', './db/preview-schema.ts', './db/admission-schema.ts', './db/reconciliation-schema.ts', './db/coverage-schema.ts', './db/assertion-schema.ts', './db/billing-schema.ts', './db/privacy-schema.ts', './db/charge-schema.ts', './db/receipt-schema.ts'],
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/ai_native_profile',
  },
});
