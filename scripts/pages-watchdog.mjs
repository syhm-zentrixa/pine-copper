// Recovery policy is separate from OS/network I/O so failures can be tested offline.
export const defaults = {
  failureThreshold: 3,
  restartCooldownMs: 5 * 60_000,
  deploymentRetryMs: 5 * 60_000,
};

export async function checkConnection(previous, io, options = {}) {
  const config = { ...defaults, ...options };
  const state = { ...previous, checkedAt: io.now() };
  const now = state.checkedAt;
  const report = (status, message) => {
    Object.assign(state, { status, message });
    return state;
  };
  await io.ensureServices();
  const tunnel = await io.tunnel();
  const healthy = tunnel && (await io.catalog(tunnel.url, true));
  if (!healthy) {
    // An outage upstream or on this Mac must not trigger a tunnel restart storm.
    const localHealthy = await io.catalog(io.localOrigin, false);
    if (!localHealthy) {
      state.tunnelFailures = 0;
      if (await io.backendAlive()) {
        state.backendFailures = 0;
        return report('upstream-unavailable', 'Pine upstream unavailable; keeping tunnel.');
      }
      state.backendFailures = (state.backendFailures || 0) + 1;
      if (
        state.backendFailures >= config.failureThreshold &&
        now - (state.backendRestartAt || 0) >= config.restartCooldownMs
      ) {
        await io.restart('api');
        Object.assign(state, { backendFailures: 0, backendRestartAt: now });
        return report('backend-restarted', 'Restarted unresponsive backend.');
      }
      return report('backend-unavailable', 'Waiting for backend recovery.');
    }
    state.backendFailures = 0;
    if (!(await io.online())) {
      state.tunnelFailures = 0;
      return report('offline', 'Internet/GitHub unavailable; retrying without restarting tunnel.');
    }
    state.tunnelFailures = (state.tunnelFailures || 0) + 1;
    if (state.tunnelFailures < config.failureThreshold)
      return report(
        'tunnel-unavailable',
        `Tunnel failed ${state.tunnelFailures}/${config.failureThreshold} checks.`,
      );
    if (now - (state.tunnelRestartAt || 0) < config.restartCooldownMs)
      return report('cooldown', 'Waiting before another tunnel restart.');
    // Persist intent first so an interrupted check cannot repeatedly restart it.
    Object.assign(state, { tunnelFailures: 0, tunnelRestartAt: now });
    await io.save(state);
    await io.restart('tunnel');
    return report('tunnel-restarted', 'Restarted unresponsive tunnel; waiting for its new URL.');
  }
  if (state.tunnelUrl !== tunnel.url)
    Object.assign(state, { retryAfter: 0, failedRunId: null, pendingUrl: null });
  Object.assign(state, { tunnelUrl: tunnel.url, tunnelFailures: 0, backendFailures: 0 });
  if (state.deployedUrl === tunnel.url && !state.pendingUrl)
    return report('healthy', 'Tunnel and Pages are connected.');
  if (state.retryAfter && now < state.retryAfter)
    return report('deployment-backoff', 'Waiting before retrying GitHub deployment.');
  try {
    if ((await io.variable()) !== tunnel.url) await io.setVariable(tunnel.url);
    // The URL is also a workflow input/run title, so crashes after dispatch do
    // not produce duplicate runs and a later URL cannot change a queued build.
    const run = await io.findRun(tunnel.url);
    if (run?.status === 'completed' && run.conclusion === 'success') {
      if (await io.pageUses(tunnel.url)) {
        Object.assign(state, {
          deployedUrl: tunnel.url,
          pendingUrl: null,
          runId: run.databaseId,
          failedRunId: null,
          retryAfter: 0,
        });
        return report('healthy', 'Verified new API URL on public GitHub Pages.');
      }
      if (now - Date.parse(run.updatedAt) < 5 * 60_000)
        return report('pages-propagating', 'Deployment succeeded; waiting for the public page.');
      // A later manual deployment can replace the page. Reconcile it again.
    } else if (run && run.status !== 'completed') {
      Object.assign(state, { pendingUrl: tunnel.url, runId: run.databaseId });
      return report('deploying', 'GitHub Pages deployment is in progress.');
    } else if (run && state.failedRunId !== run.databaseId) {
      Object.assign(state, {
        failedRunId: run.databaseId,
        retryAfter: now + config.deploymentRetryMs,
      });
      return report('deployment-failed', 'GitHub deployment failed; will retry after backoff.');
    }
    Object.assign(state, { pendingUrl: tunnel.url, retryAfter: 0 });
    await io.save(state);
    await io.dispatch(tunnel.url);
    return report('deploying', 'Dispatched GitHub Pages for the verified tunnel URL.');
  } catch (error) {
    state.retryAfter = now + config.deploymentRetryMs;
    return report('github-unavailable', `GitHub update failed: ${error.message}`);
  }
}
