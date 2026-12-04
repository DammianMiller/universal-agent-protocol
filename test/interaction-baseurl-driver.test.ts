/**
 * Base-URL manifest entries in the web interaction driver.
 *
 * A full-stack artifact (e.g. the UAP control plane: JSON API + console SPA
 * served by the same process) cannot be honestly interaction-verified from a
 * static file serve — its behavior lives behind same-origin API calls. A
 * manifest entry that is a base URL (http(s)://…) now drives the DEPLOYED
 * artifact directly: no static server is started, the browser navigates to
 * the URL itself, and the same-origin guard resolves against that origin.
 */
import { describe, expect, it } from 'vitest';
import { WebInteractionDriver } from '../src/delivery/interaction/web-driver.js';
import type { PointerBrowser } from '../src/delivery/interaction/web-driver.js';

const BASE = 'http://127.0.0.1:8082/';

function recordingBrowser(gotos: string[]): () => Promise<PointerBrowser> {
  const browser = {
    launch: async () => undefined,
    goto: async (url: string) => {
      gotos.push(url);
      return '200';
    },
    waitForLoadState: async () => undefined,
    addInitScript: async () => undefined,
    evaluate: async <T,>() => null as unknown as T,
    screenshot: async () => undefined,
    getErrors: () => [] as Array<{ kind: string; message: string }>,
    mouseMove: async () => undefined,
    mouseDown: async () => undefined,
    mouseUp: async () => undefined,
    press: async () => undefined,
    close: async () => undefined,
    viewportSize: () => ({ width: 1280, height: 720 }),
  };
  return async () => browser as unknown as PointerBrowser;
}

describe('web interaction driver base-URL entries', () => {
  it('a base-URL entry skips the static server and navigates to the artifact itself', async () => {
    const gotos: string[] = [];
    let serverStarted = false;
    const d = new WebInteractionDriver({
      projectRoot: '/tmp/fullstack-artifact',
      entry: BASE,
      browserFactory: recordingBrowser(gotos),
      serverFactory: async () => {
        serverStarted = true;
        return { url: 'http://127.0.0.1:5999/', close: () => undefined };
      },
    });
    await d.start();
    expect(serverStarted).toBe(false);
    expect(gotos).toEqual([BASE]);
  });

  it('same-origin relative gotos resolve against the base URL', async () => {
    const gotos: string[] = [];
    const d = new WebInteractionDriver({
      projectRoot: '/tmp/fullstack-artifact',
      entry: BASE,
      browserFactory: recordingBrowser(gotos),
    });
    await d.start();
    await d.runStep({ do: 'goto', url: 'costs' });
    expect(gotos).toEqual([BASE, `${BASE}costs`]);
  });

  it('off-origin navigation is still refused', async () => {
    const gotos: string[] = [];
    const d = new WebInteractionDriver({
      projectRoot: '/tmp/fullstack-artifact',
      entry: BASE,
      browserFactory: recordingBrowser(gotos),
    });
    await d.start();
    await expect(d.runStep({ do: 'goto', url: 'http://attacker.example/' })).rejects.toThrow(
      /off-origin/
    );
  });
});
