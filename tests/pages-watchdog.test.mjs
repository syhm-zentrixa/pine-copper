import test from 'node:test';
import assert from 'node:assert/strict';
import { checkConnection } from '../scripts/pages-watchdog.mjs';

function fixture(overrides = {}) {
  const calls = [];
  let now = 1_000_000;
  let variable = 'https://old.trycloudflare.com';
  let runs = [];
  const io = {
    localOrigin: 'http://127.0.0.1:8788',
    now: () => now,
    ensureServices: async () => {},
    tunnel: async () => ({ url: 'https://new.trycloudflare.com' }),
    catalog: async () => true,
    backendAlive: async () => true,
    online: async () => true,
    save: async (state) => calls.push(['save', { ...state }]),
    restart: async (name) => calls.push(['restart', name]),
    variable: async () => variable,
    setVariable: async (url) => {
      calls.push(['variable', url]);
      variable = url;
    },
    findRun: async () => runs.at(-1),
    pageUses: async () => true,
    dispatch: async (url) => {
      calls.push(['dispatch', url]);
      runs.push({ databaseId: 1, status: 'in_progress', updatedAt: new Date(now).toISOString() });
    },
    ...overrides,
  };
  return {
    io,
    calls,
    advance: (ms = 60_000) => {
      now += ms;
    },
    runs: (value) => {
      runs = value;
    },
  };
}

test('requires three failed catalog checks with healthy local API before restarting tunnel', async () => {
  const f = fixture({ catalog: async (_url, publicProbe) => !publicProbe });
  let state = {};
  for (let n = 0; n < 3; n++) {
    state = await checkConnection(state, f.io);
    f.advance();
  }
  assert.equal(state.status, 'tunnel-restarted');
  assert.deepEqual(
    f.calls.filter(([op]) => op === 'restart'),
    [['restart', 'tunnel']],
  );
  assert.equal(f.calls.at(-2)[0], 'save', 'restart intent must survive an interrupted check');
  for (let n = 0; n < 3; n++) {
    state = await checkConnection(state, f.io);
    f.advance();
  }
  assert.equal(state.status, 'cooldown');
  assert.equal(f.calls.filter(([op]) => op === 'restart').length, 1);
});

test('a healthy probe clears prior failures and avoids unnecessary deployments', async () => {
  const f = fixture();
  const state = await checkConnection(
    { tunnelFailures: 2, deployedUrl: 'https://new.trycloudflare.com' },
    f.io,
  );
  assert.equal(state.status, 'healthy');
  assert.equal(state.tunnelFailures, 0);
  assert.equal(f.calls.length, 0);
});

test('upstream failure leaves a healthy backend and tunnel alone', async () => {
  const f = fixture({ catalog: async () => false });
  const state = await checkConnection({ tunnelFailures: 2 }, f.io);
  assert.equal(state.status, 'upstream-unavailable');
  assert.equal(state.tunnelFailures, 0);
  assert.equal(f.calls.length, 0);
});

test('an Internet outage does not restart tunnels or publish a broken URL', async () => {
  const f = fixture({
    catalog: async (_url, publicProbe) => !publicProbe,
    online: async () => false,
  });
  const state = await checkConnection({ tunnelFailures: 2 }, f.io);
  assert.equal(state.status, 'offline');
  assert.equal(f.calls.length, 0);
});

test('restarts the backend only after its own health check also fails repeatedly', async () => {
  const f = fixture({ catalog: async () => false, backendAlive: async () => false });
  let state = {};
  for (let n = 0; n < 3; n++) {
    state = await checkConnection(state, f.io);
    f.advance();
  }
  assert.equal(state.status, 'backend-restarted');
  assert.deepEqual(
    f.calls.filter(([op]) => op === 'restart'),
    [['restart', 'api']],
  );
});

test('publishes only a verified URL, then waits for and verifies the deployment', async () => {
  const f = fixture();
  let state = await checkConnection({}, f.io);
  assert.equal(state.status, 'deploying');
  assert.deepEqual(
    f.calls.filter(([op]) => op === 'variable'),
    [['variable', 'https://new.trycloudflare.com']],
  );
  state = await checkConnection(state, f.io);
  assert.equal(state.status, 'deploying');
  assert.equal(f.calls.filter(([op]) => op === 'dispatch').length, 1);
  f.runs([
    {
      databaseId: 1,
      status: 'completed',
      conclusion: 'success',
      updatedAt: new Date(f.io.now()).toISOString(),
    },
  ]);
  state = await checkConnection(state, f.io);
  assert.equal(state.status, 'healthy');
  assert.equal(state.deployedUrl, 'https://new.trycloudflare.com');
  state = await checkConnection(state, f.io);
  assert.equal(state.status, 'healthy');
  assert.equal(f.calls.filter(([op]) => op === 'dispatch').length, 1);
});

test('reuses a matching queued workflow after losing local state at dispatch time', async () => {
  const f = fixture();
  f.runs([{ databaseId: 123, status: 'queued' }]);
  const state = await checkConnection({}, f.io);
  assert.equal(state.runId, 123);
  assert.equal(state.status, 'deploying');
  assert.equal(f.calls.filter(([op]) => op === 'dispatch').length, 0);
});

test('waits for CDN propagation instead of declaring the old page healthy', async () => {
  const f = fixture({ pageUses: async () => false });
  f.runs([
    {
      databaseId: 1,
      status: 'completed',
      conclusion: 'success',
      updatedAt: new Date(f.io.now()).toISOString(),
    },
  ]);
  const state = await checkConnection({}, f.io);
  assert.equal(state.status, 'pages-propagating');
  assert.equal(state.deployedUrl, undefined);
  assert.equal(f.calls.filter(([op]) => op === 'dispatch').length, 0);
});

test('backs off failed GitHub runs and retries without restarting a good tunnel', async () => {
  const f = fixture();
  f.runs([{ databaseId: 1, status: 'completed', conclusion: 'failure' }]);
  let state = await checkConnection({}, f.io);
  assert.equal(state.status, 'deployment-failed');
  state = await checkConnection(state, f.io);
  assert.equal(state.status, 'deployment-backoff');
  f.advance(5 * 60_000);
  state = await checkConnection(state, f.io);
  assert.equal(state.status, 'deploying');
  assert.equal(f.calls.filter(([op]) => op === 'dispatch').length, 1);
  assert.equal(f.calls.filter(([op]) => op === 'restart').length, 0);
});

test('GitHub auth/network failures remain retryable and do not restart the tunnel', async () => {
  const f = fixture({
    variable: async () => {
      throw new Error('gh variable failed');
    },
  });
  const state = await checkConnection({}, f.io);
  assert.equal(state.status, 'github-unavailable');
  assert.ok(state.retryAfter > f.io.now());
  assert.equal(f.calls.length, 0);
});

test('a newly recovered tunnel is not held back by an old URL deployment failure', async () => {
  const f = fixture();
  const state = await checkConnection(
    { tunnelUrl: 'https://old.trycloudflare.com', retryAfter: f.io.now() + 300_000 },
    f.io,
  );
  assert.equal(state.status, 'deploying');
});

test('real HTTP timeout drives recovery, then publishing, without touching the live tunnel', async (t) => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { catalog } = await import('../scripts/pages-watchdog-runtime.mjs');
  let tunnelHealthy = false;
  const backend = createServer((_req, res) =>
    res.end(JSON.stringify({ items: [{ id: 'fixture' }] })),
  );
  const tunnel = createServer((_req, res) => {
    if (!tunnelHealthy) return; // Deliberately hang this test-only HTTP server.
    res.setHeader('Access-Control-Allow-Origin', 'https://syhm-zentrixa.github.io');
    res.end(JSON.stringify({ items: [{ id: 'fixture' }] }));
  });
  for (const server of [backend, tunnel]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
  }
  const localOrigin = `http://127.0.0.1:${backend.address().port}`;
  const tunnelOrigin = `http://127.0.0.1:${tunnel.address().port}`;
  const f = fixture({
    localOrigin,
    tunnel: async () => ({ url: tunnelOrigin }),
    catalog: (url, cors) => catalog(url, cors, { timeout: 100 }),
  });
  f.io.restart = async (name) => {
    f.calls.push(['restart', name]);
    tunnelHealthy = true;
  };
  let state = {};
  for (let n = 0; n < 3; n++) {
    state = await checkConnection(state, f.io);
    f.advance();
  }
  assert.equal(state.status, 'tunnel-restarted');
  state = await checkConnection(state, f.io);
  assert.equal(state.status, 'deploying');
  assert.deepEqual(
    f.calls.filter(([op]) => op === 'dispatch'),
    [['dispatch', tunnelOrigin]],
  );
  f.runs([
    {
      databaseId: 1,
      status: 'completed',
      conclusion: 'success',
      updatedAt: new Date(f.io.now()).toISOString(),
    },
  ]);
  state = await checkConnection(state, f.io);
  assert.equal(state.status, 'healthy');
  assert.equal(state.deployedUrl, tunnelOrigin);
});
