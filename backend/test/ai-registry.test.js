import test from 'node:test';
import assert from 'node:assert/strict';
import { aiConfig, configProblems, createClient, listProviders, registerProvider } from '../src/services/ai/client.js';

test('provider registry: lists built-in providers and supports registering a custom provider', async () => {
  assert.ok(listProviders().includes('mock'));
  assert.ok(listProviders().includes('openai'));

  registerProvider({
    name: 'custom-test',
    preview: false,
    defaultModel: 'custom-v1',
    validateConfig: (cfg) => (cfg.apiKey ? [] : ['missing key']),
    createCaller: (cfg) => async (req) => ({
      ok: true,
      json: { echoed: req.requestBlock, model: cfg.model },
      usage: { input: 10, cached: 0, output: 5 },
      ms: 1,
    }),
  });

  assert.ok(listProviders().includes('custom-test'));
  const badCfg = aiConfig({ AI_PROVIDER: 'custom-test' });
  assert.equal(badCfg.provider, 'custom-test');
  assert.equal(badCfg.model, 'custom-v1');
  assert.deepEqual(configProblems(badCfg), ['missing key']);

  const okCfg = aiConfig({ AI_PROVIDER: 'custom-test', AI_API_KEY: 'secret' });
  assert.deepEqual(configProblems(okCfg), []);
  const client = createClient(okCfg);
  assert.equal(client.provider, 'custom-test');
  assert.equal(client.preview, false);
  const res = await client.call({ requestBlock: 'hello' });
  assert.deepEqual(res.json, { echoed: 'hello', model: 'custom-v1' });
});
