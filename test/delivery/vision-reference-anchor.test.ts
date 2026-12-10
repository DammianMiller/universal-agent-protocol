import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { corroborateFindings, judgeScreenshots } from '../../src/delivery/vision-judge.js';
import type { ReferenceVisionPair } from '../../src/delivery/reference-evidence.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const VERDICT = JSON.stringify({
  score: 8,
  axes: { completeness: 8, craftDensity: 8, cohesionPolish: 8, framingErgonomics: 8, runtimeIntegrity: 8 },
  tickets: [],
  findings: [],
});

interface CapturedBody {
  model: string;
  messages: Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
}

function shot(name: string, buf: Buffer = PNG): string {
  const dir = mkdtempSync(join(tmpdir(), `uap-vref-${name}-`));
  const p = join(dir, `${name}.png`);
  writeFileSync(p, buf);
  return p;
}

async function capture(paths: {
  shots: string[];
  refs?: string[];
  pairs?: ReferenceVisionPair[];
}): Promise<CapturedBody | null> {
  const holder: { init?: { body: string } } = {};
  const capturingFetch = (async (_url: unknown, init: { body: string }) => {
    holder.init = init;
    return { ok: true, json: async () => ({ choices: [{ message: { content: VERDICT } }] }) } as unknown as Response;
  }) as unknown as typeof fetch;
  const verdict = await judgeScreenshots(
    paths.shots,
    'the spec',
    '',
    capturingFetch as never,
    paths.refs,
    paths.pairs
  );
  expect(verdict?.score).toBe(8);
  if (!holder.init) return null;
  return JSON.parse(holder.init.body) as CapturedBody;
}

function fivePairs(): ReferenceVisionPair[] {
  return Array.from({ length: 5 }, (_, index) => {
    const id = index + 1;
    return {
      captureId: `capture-${id}`,
      view: 'overview',
      outputPath: shot(`overflow-out-${id}`, Buffer.from(`output-${id}`)),
      outputAtMs: id * 10,
      referenceId: `ref-${id}`,
      referencePath: shot(`overflow-ref-${id}`, Buffer.from(`reference-${id}`)),
      referenceAtMs: id * 100,
    };
  });
}

describe('vision judge reference anchoring (U-B)', () => {
  it('labels reference frames as the bar and anchors the rubric to them', async () => {
    process.env.UAP_VISION_ENDPOINT = 'http://vision.invalid/v1';
    process.env.UAP_VISION_MODEL = 'test';
    process.env.UAP_VISION_SAMPLES = '1';
    try {
      const out = shot('out');
      const ref = shot('ref');
      const body = await capture({ shots: [out], refs: [ref] });
      expect(body).not.toBeNull();
      const texts = body!.messages[0].content.filter((c) => c.type === 'text').map((c) => c.text ?? '');
      expect(texts.some((t) => t.includes('REFERENCE TARGET'))).toBe(true);
      expect(texts.some((t) => t.includes('OUTPUT UNDER REVIEW'))).toBe(true);
      expect(texts.some((t) => t.includes('REFERENCE ANCHORING'))).toBe(true);
      expect(texts.some((t) => t.includes('matches or EXCEEDS the reference'))).toBe(true);
      const images = body!.messages[0].content.filter((c) => c.type === 'image_url');
      expect(images).toHaveLength(2); // one reference + one output frame
    } finally {
      delete process.env.UAP_VISION_ENDPOINT;
      delete process.env.UAP_VISION_MODEL;
      delete process.env.UAP_VISION_SAMPLES;
    }
  });

  it('sends exactly two images with capture, view, and timing labels for an ID pair', async () => {
    process.env.UAP_VISION_ENDPOINT = 'http://vision.invalid/v1';
    process.env.UAP_VISION_MODEL = 'test';
    process.env.UAP_VISION_SAMPLES = '1';
    try {
      const out = shot('paired-out');
      const ref = shot('paired-ref');
      const body = await capture({ shots: [out], pairs: [{
        captureId: 'hero', view: 'overview', outputPath: out, outputAtMs: 12,
        referenceId: 'ref-2', referencePath: ref, referenceAtMs: 2000,
      }] });
      if (!body) throw new Error('expected paired judge request');
      const content = body.messages[0]?.content ?? [];
      const text = content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join(' ');
      expect(text).toContain('PAIRED REFERENCE EVIDENCE');
      expect(text).toContain('CAPTURE hero');
      expect(text).toContain('VIEW overview');
      expect(text).toContain('OUTPUT TIME 12ms');
      expect(text).toContain('REFERENCE ref-2');
      expect(text).toContain('REFERENCE TIME 2000ms');
      expect(content.filter((part) => part.type === 'image_url')).toHaveLength(2);
      expect(text).not.toContain('REFERENCE TARGET —');
    } finally {
      delete process.env.UAP_VISION_ENDPOINT;
      delete process.env.UAP_VISION_MODEL;
      delete process.env.UAP_VISION_SAMPLES;
    }
  });

  it('corroborates a comparison against both paired images', async () => {
    process.env.UAP_VISION_ENDPOINT = 'http://vision.invalid/v1';
    process.env.UAP_VISION_MODEL = 'test';
    try {
      const out = shot('corroborate-out');
      const ref = shot('corroborate-ref');
      const holder: { init?: { body: string } } = {};
      const fetchImpl = (async (_url: unknown, init: { body: string }) => {
        holder.init = init;
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"visible":true,"where":"roof apex in both frames"}' } }] }),
        } as unknown as Response;
      }) as unknown as typeof fetch;
      const result = await corroborateFindings(['roof apex differs'], [out], fetchImpl as never, [{
        captureId: 'hero', view: 'overview', outputPath: out, outputAtMs: 8,
        referenceId: 'ref-1', referencePath: ref, referenceAtMs: 800,
      }]);
      expect(result.kept).toEqual(['roof apex differs [seen: roof apex in both frames]']);
      if (!holder.init) throw new Error('expected corroboration request');
      const body = JSON.parse(holder.init.body) as CapturedBody;
      const content = body.messages[0]?.content ?? [];
      const text = content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join(' ');
      expect(content.filter((part) => part.type === 'image_url')).toHaveLength(2);
      expect(text).toContain('inspect BOTH the output and reference images');
      expect(text).toContain('OUTPUT TIME 8ms');
      expect(text).toContain('REFERENCE TIME 800ms');
    } finally {
      delete process.env.UAP_VISION_ENDPOINT;
      delete process.env.UAP_VISION_MODEL;
    }
  });

  it('keeps outputs beyond the four-pair cap as unpaired judge evidence', async () => {
    process.env.UAP_VISION_ENDPOINT = 'http://vision.invalid/v1';
    process.env.UAP_VISION_MODEL = 'test';
    process.env.UAP_VISION_SAMPLES = '1';
    try {
      const pairs = fivePairs();
      const body = await capture({ shots: pairs.map((pair) => pair.outputPath), pairs });
      if (!body) throw new Error('expected capped judge request');
      const content = body.messages[0]?.content ?? [];
      const text = content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join(' ');
      const images = content.filter((part) => part.type === 'image_url');
      expect(text).toContain('CAPTURE capture-4');
      expect(text).not.toContain('CAPTURE capture-5');
      expect(images).toHaveLength(9);
      expect(images.map((part) => part.image_url?.url)).toContain(
        `data:image/png;base64,${Buffer.from('output-5').toString('base64')}`,
      );
    } finally {
      delete process.env.UAP_VISION_ENDPOINT;
      delete process.env.UAP_VISION_MODEL;
      delete process.env.UAP_VISION_SAMPLES;
    }
  });

  it('keeps outputs beyond the four-pair cap as unpaired corroboration evidence', async () => {
    process.env.UAP_VISION_ENDPOINT = 'http://vision.invalid/v1';
    process.env.UAP_VISION_MODEL = 'test';
    try {
      const pairs = fivePairs();
      const holder: { init?: { body: string } } = {};
      const fetchImpl = (async (_url: unknown, init: { body: string }) => {
        holder.init = init;
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"visible":true,"where":"frame"}' } }] }),
        } as unknown as Response;
      }) as unknown as typeof fetch;
      await corroborateFindings(['compare frames'], pairs.map((pair) => pair.outputPath), fetchImpl as never, pairs);
      if (!holder.init) throw new Error('expected capped corroboration request');
      const body = JSON.parse(holder.init.body) as CapturedBody;
      const content = body.messages[0]?.content ?? [];
      const text = content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join(' ');
      const images = content.filter((part) => part.type === 'image_url');
      expect(text).toContain('CAPTURE capture-4');
      expect(text).not.toContain('CAPTURE capture-5');
      expect(images).toHaveLength(9);
      expect(images.map((part) => part.image_url?.url)).toContain(
        `data:image/png;base64,${Buffer.from('output-5').toString('base64')}`,
      );
    } finally {
      delete process.env.UAP_VISION_ENDPOINT;
      delete process.env.UAP_VISION_MODEL;
    }
  });

  it('keeps the message shape unchanged without a reference', async () => {
    process.env.UAP_VISION_ENDPOINT = 'http://vision.invalid/v1';
    process.env.UAP_VISION_MODEL = 'test';
    process.env.UAP_VISION_SAMPLES = '1';
    try {
      const out = shot('solo');
      const body = await capture({ shots: [out] });
      expect(body).not.toBeNull();
      const texts = body!.messages[0].content.filter((c) => c.type === 'text').map((c) => c.text ?? '');
      expect(texts.some((t) => t.includes('REFERENCE'))).toBe(false);
      expect(body!.messages[0].content.filter((c) => c.type === 'image_url')).toHaveLength(1);
    } finally {
      delete process.env.UAP_VISION_ENDPOINT;
      delete process.env.UAP_VISION_MODEL;
      delete process.env.UAP_VISION_SAMPLES;
    }
  });
});
