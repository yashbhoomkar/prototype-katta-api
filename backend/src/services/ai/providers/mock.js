import { mockReview } from '../mock.js';

/**
 * Built-in offline mock interviewer provider (no network calls).
 */
export const mockProvider = {
  name: 'mock',
  preview: true,
  defaultModel: 'mock-interviewer',
  validateConfig: () => [],
  createCaller(config, { sleep, now }) {
    return async function callMock({ mock }) {
      const t0 = now();
      if (config.mockDelayMs) await sleep(config.mockDelayMs);
      if (!mock) return { ok: false, why: 'mock needs the pack', usage: null, ms: now() - t0 };
      return {
        ok: true,
        json: mockReview(mock),
        usage: { input: 0, cached: 0, output: 0 },
        ms: now() - t0,
      };
    };
  },
};
