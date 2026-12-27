#!/usr/bin/env node
import { createInterface } from 'node:readline';

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
  if (method === 'account/usage/read') {
    console.log(JSON.stringify({ id, result: { dailyUsageBuckets: [{ startDate: '2026-12-01', tokens: 730000 }] } }));
  }
}
