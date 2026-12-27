import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  test: {
    environment: 'node',
    include: ['packages/**/*.test.ts', 'packages/**/*.test.mjs', 'db/**/*.test.ts', 'lib/**/*.test.ts', 'lib/**/*.test.tsx', 'app/**/*.test.{ts,tsx}'],
  },
});
