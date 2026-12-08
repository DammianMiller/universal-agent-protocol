/**
 * Loss 10:B remediation — the raw-CDP authored-gate lint.
 *
 * T4 fn10-fn12 (2026-12-07): hand-rolled CDP clients over the raw `ws`
 * WebSocket intermittently die with '"Runtime.enable" wasn't found', so inner
 * gate scores reflected driver deaths, not artifact state. playwright-core is
 * a runtime dependency; the authoring prompt steers toward it and
 * `detectRawCdpClient` now makes that steer a contract: raw-CDP gates are
 * rejected and regenerated during authoring, and a repair that reintroduces
 * one is refused.
 */
import { describe, it, expect } from 'vitest';
import { detectRawCdpClient } from '../../src/delivery/self-gate.js';

const RAW_CDP_SCRIPT = `#!/bin/bash
node -e '
const WebSocket = require("ws");
const ws = new WebSocket(process.env.CDP_URL);
ws.on("open", () => ws.send(JSON.stringify({id:1, method:"Runtime.enable"})));
'
`;

const PLAYWRIGHT_SCRIPT = `#!/bin/bash
node -e '
const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto("http://localhost:4000");
  console.log(await page.title());
  await browser.close();
})();
'
`;

describe('detectRawCdpClient (authored-gate structural lint)', () => {
  it('flags a hand-rolled ws WebSocket client speaking CDP', () => {
    const verdict = detectRawCdpClient(RAW_CDP_SCRIPT);
    expect(verdict).toBeTruthy();
    expect(verdict).toContain('hand-rolled CDP client');
    expect(verdict).toContain('playwright-core');
  });

  it('flags the CDP variants the driver deaths came from', () => {
    for (const tell of ['webSocketDebuggerUrl', 'Target.createTarget', 'Page.navigate']) {
      const script = RAW_CDP_SCRIPT.replace('Runtime.enable', tell);
      expect(detectRawCdpClient(script), tell).toBeTruthy();
    }
  });

  it('passes a playwright-core browser gate (the sanctioned transport)', () => {
    expect(detectRawCdpClient(PLAYWRIGHT_SCRIPT)).toBeNull();
  });

  it('passes gates that never touch a browser', () => {
    expect(detectRawCdpClient('#!/bin/bash\nnpm test\n')).toBeNull();
    expect(detectRawCdpClient('')).toBeNull();
  });

  it('raw CDP via playwright is not a hand-rolled client (CDP session API is fine)', () => {
    const script = `#!/bin/bash
node -e '
const { chromium } = require("playwright-core");
const context = await browser.newContext();
const session = await context.newCDPSession(await context.newPage());
session.send("Runtime.enable");
'
`;
    expect(detectRawCdpClient(script)).toBeNull();
  });

  it('a raw ws client with no CDP vocabulary is not flagged (not a CDP client)', () => {
    const script = `#!/bin/bash
node -e '
const WebSocket = require("ws");
new WebSocket("ws://localhost:8080/echo");
'
`;
    expect(detectRawCdpClient(script)).toBeNull();
  });
});
