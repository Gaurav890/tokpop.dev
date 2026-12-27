import manifest from '../package.json' with { type: 'json' };
import { z } from 'zod';
import { importer, id } from '@tokpop/decision-contracts/shared';
import { decisionReceipt } from '@tokpop/decision-contracts';
import { load } from './local.mjs';
import { localChoice, precheck, profile, task } from './decisions.mjs';
const schemas = {
  resolve_dependency: z.strictObject({
    task: z.literal(task),
    node: z.enum(['22', '24']),
    module: z.literal('esm'),
    require: z.tuple([z.literal('keep_ids')]),
    importer: importer.default('.'),
  }),
  explain_decision: z.strictObject({ decision: id }),
  check_dependency_diff: z.strictObject({
    base: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][\w.-]*(?:\/[\w.-]+)*$/),
  }),
};
const descriptions = {
  resolve_dependency: 'Compare reviewed candidates for one supported task and importer.',
  explain_decision: 'Read a saved decision for the selected project.',
  check_dependency_diff: 'Compare the selected project with a local Git ref.',
};
const result = (id, value) => ({ jsonrpc: '2.0', id, result: value });
const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
export function protocol(ctx) {
  let initialized = false,
    ready = false;
  return async (m) => {
    const id = m?.id ?? null;
    if (
      m?.jsonrpc !== '2.0' ||
      typeof m.method !== 'string' ||
      (id !== null && typeof id !== 'string' && !Number.isSafeInteger(id))
    )
      return error(null, -32600, 'Invalid request');
    if (!Object.hasOwn(m, 'id')) {
      if (m.method === 'notifications/initialized' && initialized) ready = true;
      return null;
    }
    if (m.method === 'initialize' && !initialized) {
      if (
        typeof m.params?.protocolVersion !== 'string' ||
        !m.params?.clientInfo ||
        typeof m.params?.capabilities !== 'object'
      )
        return error(id, -32602, 'Invalid initialization');
      initialized = true;
      const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      return result(id, {
        protocolVersion: supported.includes(m.params.protocolVersion)
          ? m.params.protocolVersion
          : supported[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'tokpop', version: manifest.version },
      });
    }
    if (m.method === 'ping') return result(id, {});
    if (!ready) return error(id, -32002, 'Initialization required');
    if (m.method === 'tools/list')
      return result(id, {
        tools: Object.entries(schemas).map(([name, schema]) => ({
          name,
          description: descriptions[name],
          inputSchema: z.toJSONSchema(schema),
          annotations: { readOnlyHint: true, destructiveHint: false },
        })),
      });
    if (m.method !== 'tools/call') return error(id, -32601, 'Method unavailable');
    const name = m.params?.name;
    if (!Object.hasOwn(schemas, name ?? '')) return error(id, -32602, 'Unknown tool');
    const args = schemas[name].safeParse(m.params.arguments ?? {});
    if (!args.success) return error(id, -32602, 'Invalid tool arguments');
    try {
      const a = args.data;
      let value;
      if (name === 'check_dependency_diff') value = await precheck(ctx.root, a.base, ctx);
      if (name === 'resolve_dependency') {
        const q = { task, profile: profile(a.node, a.module), require: a.require, importer: a.importer },
          link = await load(ctx.dir, 'link');
        value = link
          ? await ctx.request(link.origin, 'decisions/preview', {
              method: 'POST',
              token: ctx.keyring('get', link.id),
              body: q,
            })
          : await localChoice(ctx.dir, q);
      }
      if (name === 'explain_decision') {
        const saved = await load(ctx.dir, a.decision);
        if (!saved?.result) throw Error();
        decisionReceipt.parse(saved.result.receipt);
        if (saved.link) {
          const link = await load(ctx.dir, 'link');
          if (link?.id !== saved.link) throw Error();
          value = await ctx.request(link.origin, 'decisions/' + a.decision, {
            token: ctx.keyring('get', link.id),
          });
        } else value = saved.result;
      }
      return result(id, { content: [{ type: 'text', text: JSON.stringify(value) }] });
    } catch {
      return result(id, {
        isError: true,
        content: [{ type: 'text', text: 'Resource unavailable for this project.' }],
      });
    }
  };
}
export async function serve(ctx, stream = process.stdin, out = process.stdout) {
  const dispatch = protocol(ctx);
  let carry = Buffer.alloc(0);
  for await (const chunk of stream) {
    const data = Buffer.concat([carry, chunk]);
    let start = 0,
      end;
    while ((end = data.indexOf(10, start)) !== -1) {
      const bytes = data.subarray(start, end);
      start = end + 1;
      if (bytes.length > 32768) throw Error('INPUT_LIMIT');
      if (!bytes.length) continue;
      let response;
      try {
        response = await dispatch(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      } catch {
        response = error(null, -32700, 'Invalid JSON');
      }
      if (response)
        await new Promise((resolve, reject) =>
          out.write(JSON.stringify(response) + '\n', (e) => (e ? reject(e) : resolve())),
        );
    }
    carry = Buffer.from(data.subarray(start));
    if (carry.length > 32768) throw Error('INPUT_LIMIT');
  }
}
