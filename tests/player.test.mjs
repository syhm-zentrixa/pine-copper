import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { createElement as h, act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

let MediaPlayer, LanguageProvider, Player;
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
const originalFetch = globalThis.fetch;
before(async () => {
  await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      react(),
      {
        name: 'player-test-entry',
        resolveId: (id) => (id === 'player-test-entry' ? '\0player-test-entry' : undefined),
        load: (id) =>
          id === '\0player-test-entry'
            ? `
        export { default as MediaPlayer } from ${JSON.stringify(resolve('src/components/MediaPlayer.tsx'))};
        export { LanguageProvider } from ${JSON.stringify(resolve('src/i18n.tsx'))};
        export { default as Player } from ${JSON.stringify(resolve('src/features/Player.tsx'))};
      `
            : undefined,
      },
    ],
    build: {
      ssr: true,
      outDir: '.data/player-tests',
      rollupOptions: { input: 'player-test-entry', output: { entryFileNames: 'entry.mjs' } },
    },
  });
  ({ MediaPlayer, LanguageProvider, Player } = await import(
    pathToFileURL(resolve('.data/player-tests/entry.mjs'))
  ));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
});
after(() => {
  globalThis.fetch = originalFetch;
  dom.window.close();
});

const episode = (n) => ({
  id: String(n),
  number: n,
  available: true,
  title: '',
  cover: '',
  url: `/episode-${n}.mp4`,
  duration: 60,
  subtitles: [],
});
function mount(t, safari = true) {
  const proto = dom.window.HTMLVideoElement.prototype;
  if (safari)
    proto.webkitSetPresentationMode = function (mode) {
      this.webkitPresentationMode = mode;
    };
  else delete proto.webkitSetPresentationMode;
  const calls = [];
  proto.play = function () {
    calls.push(['play', this]);
    return Promise.resolve();
  };
  proto.pause = function () {
    calls.push(['pause', this]);
  };
  proto.load = function () {
    calls.push(['load', this]);
    this.webkitPresentationMode = 'inline';
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
    globalThis.fetch = originalFetch;
  });
  return {
    container,
    calls,
    root,
    render: async (props) =>
      act(() =>
        root.render(
          h(
            LanguageProvider,
            null,
            h(MediaPlayer, {
              source: episode(1),
              poster: '',
              autoStart: true,
              onNearEnd() {},
              onEnded() {},
              onRetry() {},
              ...props,
            }),
          ),
        ),
      ),
  };
}

test('Safari keeps the PiP video node and never clears its source between episodes', async (t) => {
  const ui = mount(t);
  await ui.render({ nextSource: episode(2) });
  const video = ui.container.querySelector('video[aria-hidden="false"]');
  video.webkitSetPresentationMode('picture-in-picture');
  ui.calls.length = 0;
  await ui.render({ source: episode(2), nextSource: episode(3) });
  assert.ok(
    ui.container.querySelector('video[aria-hidden="false"]') === video,
    'PiP video node was replaced',
  );
  assert.equal(video.webkitPresentationMode, 'picture-in-picture');
  assert.equal(video.getAttribute('src'), '/episode-2.mp4');
  assert.equal(
    ui.calls.some(([op, node]) => node === video && ['pause', 'load'].includes(op)),
    false,
  );
});

test('Safari switches to the prepared source inside ended, before React changes episodes', async (t) => {
  const ui = mount(t);
  let ended = 0;
  await ui.render({ nextSource: episode(2), onEnded: () => ended++ });
  const video = ui.container.querySelector('video[aria-hidden="false"]');
  video.webkitSetPresentationMode('picture-in-picture');
  ui.calls.length = 0;
  await act(() => video.dispatchEvent(new dom.window.Event('ended', { bubbles: true })));
  assert.equal(ended, 1);
  assert.equal(video.getAttribute('src'), '/episode-2.mp4');
  assert.ok(ui.calls.some(([op, node]) => op === 'play' && node === video));
  assert.equal(video.webkitPresentationMode, 'picture-in-picture');
});

test('other browsers still promote the buffered video node', async (t) => {
  const ui = mount(t, false);
  await ui.render({ nextSource: episode(2) });
  const prepared = ui.container.querySelector('video[aria-hidden="true"]');
  await ui.render({ source: episode(2) });
  assert.ok(
    ui.container.querySelector('video[aria-hidden="false"]') === prepared,
    'buffered video node was replaced',
  );
});

test('a slow or failed next-source request keeps the Safari player mounted for retry', async (t) => {
  const ui = mount(t);
  const detail = {
    id: 'test',
    title: 'Test',
    cover: '',
    episodeCount: 2,
    tags: [],
    episodes: [episode(1), episode(2)],
  };
  let rejectNext;
  globalThis.fetch = async (url) => {
    if (url === '/api/dramas/test') return Response.json(detail);
    if (url === '/api/dramas/test/episodes/1') return Response.json(episode(1));
    return new Promise((_, reject) => {
      rejectNext = reject;
    });
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  t.after(() => client.clear());
  await act(async () => {
    ui.root.render(
      h(
        QueryClientProvider,
        { client },
        h(
          LanguageProvider,
          null,
          h(
            MemoryRouter,
            { initialEntries: ['/watch/test?episode=1'] },
            // Player reads its route id from a matched route.
            h(TestRoute),
          ),
        ),
      ),
    );
  });
  // React Query schedules observer notifications on the following task.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const video = ui.container.querySelector('video');
  assert.ok(video);
  video.webkitSetPresentationMode('picture-in-picture');
  const next = Array.from(ui.container.querySelectorAll('button')).find((b) =>
    b.textContent.includes('Tập tiếp'),
  );
  await act(() => next.click());
  assert.ok(ui.container.querySelector('video') === video, 'pending query must not unmount PiP');
  await act(async () => {
    rejectNext(new Error('Offline'));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.ok(ui.container.querySelector('video') === video, 'failed query must not unmount PiP');
  assert.equal(video.webkitPresentationMode, 'picture-in-picture');
});

// These imports remain outside the bundled app so the test uses the real router.
import { Routes, Route } from 'react-router-dom';
function TestRoute() {
  return h(Routes, null, h(Route, { path: '/watch/:id', element: h(Player) }));
}

test('Chrome PiP keeps the current video instead of promoting the hidden preloader', async (t) => {
  const ui = mount(t, false);
  await ui.render({ nextSource: episode(2) });
  const video = ui.container.querySelector('video[aria-hidden="false"]');
  Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, value: video });
  t.after(() => delete document.pictureInPictureElement);
  await act(() => video.dispatchEvent(new dom.window.Event('enterpictureinpicture')));
  await ui.render({ source: episode(2), nextSource: episode(3) });
  assert.ok(ui.container.querySelector('video[aria-hidden="false"]') === video);
  assert.equal(video.getAttribute('src'), '/episode-2.mp4');
});

test('PiP detected at ended pins the video even if the next source is still pending', async (t) => {
  const ui = mount(t, false);
  await ui.render({});
  const video = ui.container.querySelector('video');
  Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, value: video });
  t.after(() => delete document.pictureInPictureElement);
  await act(() => video.dispatchEvent(new dom.window.Event('ended', { bubbles: true })));
  await ui.render({ source: episode(2) });
  assert.ok(ui.container.querySelector('video[aria-hidden="false"]') === video);
});
