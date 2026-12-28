import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, appendFile, readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { openDedicatedSource } from '../../packages/usage-core/src/dedicated-readers.mjs';

const bins = { claude: '/pins/claude', codex: '/pins/codex' };
const pins = { claude: '2.1.308', codex: '0.180.0-alpha.5.1' };
const marker = 'private-fixture-' + randomUUID();
const model = { claude: 'claude-sonnet-4-6', codex: 'fixture-model' };
if (
  process.platform !== 'linux' ||
  process.getuid() === 0 ||
  Object.values(networkInterfaces())
    .flat()
    .some((i) => !i?.internal)
)
  throw Error('Run as the unprivileged fixture user in a network-disabled Linux container');
const env = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  LANG: 'C.UTF-8',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DO_NOT_TRACK: '1',
  CI: '1',
};
const versions = Object.fromEntries(
  Object.entries(bins).map(([source, bin]) => {
    const version = execFileSync(bin, ['--version'], { env, encoding: 'utf8' })
      .trim()
      .split(/\s+/)
      .find((s) => s === pins[source]);
    assert.ok(version, 'Unexpected client version');
    return [source, version];
  }),
);

const bundled = JSON.parse(
  execFileSync(bins.codex, ['debug', 'models', '--bundled'], {
    env,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  }),
);
const textModel = bundled.models.find(
  (entry) => entry.supported_in_api && entry.visibility === 'list' && !entry.tool_mode,
);
assert.ok(textModel, 'Pinned catalog lacks a text-mode fixture model');
model.codex = textModel.slug;

// The inputs are manufactured here. Only native client output is passed to the dedicated reader.
function fixtureResponse(source, response, id, usage) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const send = (name, data) =>
    response.write('event: ' + name + '\ndata: ' + JSON.stringify({ type: name, ...data }) + '\n\n');
  if (source === 'claude') {
    const counts = {
      input_tokens: usage.input,
      cache_read_input_tokens: usage.cached,
      cache_creation_input_tokens: 0,
      output_tokens: usage.output,
    };
    send('message_start', {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: model.claude,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...counts, output_tokens: 0 },
      },
    });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: marker } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: counts });
    send('message_stop', {});
  } else {
    const item = {
      id: 'msg_' + id,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: marker, annotations: [] }],
    };
    const base = { id: 'resp_' + id, object: 'response', created_at: 1700000000, model: model.codex };
    send('response.created', { response: { ...base, status: 'in_progress', output: [] } });
    send('response.output_item.added', {
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    });
    send('response.output_text.delta', {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: marker,
    });
    send('response.output_item.done', { output_index: 0, item });
    send('response.completed', {
      response: {
        ...base,
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: usage.input + usage.cached,
          input_tokens_details: { cached_tokens: usage.cached },
          output_tokens: usage.output,
          output_tokens_details: { reasoning_tokens: 2 },
          total_tokens: usage.input + usage.cached + usage.output,
        },
      },
    });
  }
  response.end();
}

function startAppThread(child, dir) {
  const state = { thread: null, terminal: false };
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  createInterface({ input: child.stdout }).on('line', (line) => {
    const event = JSON.parse(line);
    if (event.error || (event.id !== undefined && event.method)) {
      child.stdin.end();
      return;
    }
    if (event.id === 1) {
      send({ method: 'initialized' });
      send({
        id: 2,
        method: 'thread/start',
        params: {
          model: model.codex,
          modelProvider: 'fixture',
          ephemeral: true,
          cwd: dir,
          approvalPolicy: 'on-request',
          sandbox: 'read-only',
        },
      });
    } else if (event.id === 2) {
      const thread = event.result?.thread;
      if (!thread?.id || thread.turns?.length !== 0 || event.result.model !== model.codex) {
        child.stdin.end();
        return;
      }
      state.thread = thread.id;
      send({
        id: 3,
        method: 'turn/start',
        params: { threadId: thread.id, input: [{ type: 'text', text: marker, text_elements: [] }] },
      });
    } else if (event.method === 'turn/completed') {
      state.terminal = event.params.threadId === state.thread && event.params.turn.status === 'completed';
      child.stdin.end();
    }
  });
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'fixture', version: '1' } } });
  return state;
}

async function capture(protocol, scenario) {
  const app = protocol === 'app-server-v2',
    source = protocol === 'claude-session-v1' ? 'claude' : 'codex';
  const dir = await mkdtemp(join(tmpdir(), 'meter-native-')),
    session = randomUUID();
  const counts =
    scenario === 'retry' ? { input: 60, cached: 40, output: 10 } : { input: 100, cached: 40, output: 20 };
  let calls = 0,
    child,
    stdout = '',
    timedOut = false,
    oversize = false;
  const server = createServer((req, res) => {
    req.resume();
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method !== 'POST' || path !== (source === 'claude' ? '/v1/messages' : '/v1/responses')) {
      res.writeHead(404);
      res.end();
      return;
    }
    calls++;
    if (scenario === 'interrupted') {
      child.kill('SIGKILL');
      res.destroy();
      return;
    }
    if (scenario === 'retry' && calls === 1) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': '0' });
      res.end(
        JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'fixture retry' } }),
      );
      return;
    }
    fixtureResponse(source, res, randomUUID(), counts);
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    const catalogFile = join(dir, 'fixture-catalog.json');
    if (source === 'codex')
      await writeFile(catalogFile, JSON.stringify({ models: [textModel] }), { mode: 0o600 });
    const provider = [
      '-c',
      'model_catalog_json="' + catalogFile + '"',
      '-c',
      'model_provider="fixture"',
      '-c',
      'model_providers.fixture.name="Local fixture"',
      '-c',
      'model_providers.fixture.base_url="' + url + '/v1"',
      '-c',
      'model_providers.fixture.wire_api="responses"',
      '-c',
      'model_providers.fixture.supports_websockets=false',
    ];
    const args =
      source === 'claude'
        ? [
            '--print',
            '--bare',
            '--verbose',
            '--output-format',
            'stream-json',
            '--strict-mcp-config',
            '--tools',
            '',
            '--setting-sources',
            '',
            '--session-id',
            session,
            '--model',
            model.claude,
            '--system-prompt',
            'Offline fixture.',
            marker,
          ]
        : app
          ? ['app-server', ...provider]
          : [
              'exec',
              '--json',
              '--ephemeral',
              '--ignore-user-config',
              '--ignore-rules',
              '--skip-git-repo-check',
              '--sandbox',
              'read-only',
              '-m',
              model.codex,
              ...provider,
              marker,
            ];
    child = spawn(bins[source], args, {
      cwd: dir,
      env: {
        ...env,
        ...(source === 'claude'
          ? { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'fixture-only', CLAUDE_CONFIG_DIR: dir }
          : {}),
      },
      stdio: [app ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length > 1_000_000) {
        oversize = true;
        child.kill('SIGKILL');
      } else stdout += chunk;
    });
    const appState = app ? startAppThread(child, dir) : null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.ok(
      !timedOut && !oversize && (scenario === 'interrupted' ? code === null : code === 0),
      source + ' ' + scenario + ' failed, model requests ' + calls,
    );
    assert.equal(calls, scenario === 'retry' ? 2 : 1, source + ' unexpected model request count');
    const frames = stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((s) => JSON.parse(s));
    const id =
      source === 'claude'
        ? session
        : app
          ? appState.thread
          : frames.find((e) => e.type === 'thread.started')?.thread_id;
    if (app && scenario !== 'interrupted') assert.ok(appState.terminal, 'Missing terminal App Server turn');
    assert.ok(id, 'Missing native source identity');
    let recorded = stdout;
    if (app) {
      // The client writes notifications to its selected event stream. Keep every notification, including warnings.
      recorded =
        stdout
          .split('\n')
          .filter((line) => line && JSON.parse(line).method)
          .join('\n') + '\n';
    }
    if (source === 'claude') {
      // Only the new, private fixture directory is searched for this invocation's exact session.
      const paths = (await readdir(dir, { recursive: true })).filter(
        (n) => n.split('/').at(-1) === session + '.jsonl',
      );
      assert.ok(
        scenario === 'interrupted' ? paths.length <= 1 : paths.length === 1,
        'Unexpected number of generated session files',
      );
      recorded = paths.length ? await readFile(join(dir, paths[0]), 'utf8') : '';
    }
    const file = join(dir, 'selected.ndjson');
    await writeFile(file, '', { mode: 0o600 });
    const handle = await openDedicatedSource({
      file,
      session: id,
      protocol,
      ...(app
        ? {
            baseline: {
              uncached_input: 0,
              cache_read: 0,
              cache_write_5m: 0,
              cache_write_1h: 0,
              output: 0,
              reasoning: 0,
            },
          }
        : {}),
      model: model[source],
      span: 'span-fixture',
      attempt: scenario === 'retry' ? 2 : 1,
      segment: 1,
      basis: 'api',
      catalog: [{ source, adapter: app ? 2 : 1, model: model[source], alias: 'fixture' }],
    });
    let result;
    try {
      await appendFile(file, recorded);
      result = await handle.finish({ complete: scenario !== 'interrupted' });
    } finally {
      await handle.close();
    }
    const normalized = JSON.stringify(result);
    for (const event of result.events)
      assert.ok(
        !Object.keys(event).some((k) => /billed|actual|price|cost/i.test(k)) && event.rate_key === null,
        'Unexpected money claim from client output',
      );
    assert.ok(
      ![marker, id, dir].some((secret) => normalized.includes(secret)),
      'Private fixture data in reader output',
    );
    assert.equal(
      result.events.length,
      scenario === 'interrupted' ? 0 : 1,
      source + ' ' + scenario + ' unexpected observations ' + result.gap_codes.join(','),
    );
    if (scenario === 'interrupted') assert.equal(result.coverage, 'partial');
    else {
      assert.ok(recorded.includes(marker), 'Missing privacy sentinel in native source');
      const units = result.events[0].units;
      assert.deepEqual(
        [units.uncached, units.read, units.output],
        [counts.input, counts.cached, counts.output],
      );
      if (source === 'codex') assert.equal(units.reasoning_subset, 2);
      if (units.write_5m === null || units.write_1h === null) {
        assert.equal(result.coverage, 'partial');
        assert.ok(result.gap_codes.includes('MISSING_COUNTER'));
      } else {
        assert.equal(units.write_5m, 0);
        assert.equal(units.write_1h, 0);
        if (scenario === 'retry' && result.diagnostics.includes('LIMIT_OR_INTERRUPTION')) {
          assert.equal(result.coverage, 'partial');
          assert.ok(result.gap_codes.includes('MISSING_RANGE'));
        } else
          assert.equal(
            result.coverage,
            'complete',
            source + ' ' + scenario + ' ' + result.gap_codes.join(','),
          );
      }
    }
    return {
      source,
      protocol,
      version: versions[source],
      scenario,
      modelRequests: calls,
      coverage: result.coverage,
      gaps: result.gap_codes,
      units: result.events[0]?.units ?? null,
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
}
const cases = [];
for (const protocol of ['claude-session-v1', 'exec-json-v1', 'app-server-v2'])
  for (const scenario of ['clean', 'retry', 'interrupted']) cases.push(await capture(protocol, scenario));
console.log(
  JSON.stringify(
    { kind: 'pinned native clients with loopback provider fixtures', cases, liveSourceReview: 'pending' },
    null,
    2,
  ),
);
