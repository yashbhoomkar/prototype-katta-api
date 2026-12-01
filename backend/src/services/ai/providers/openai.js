const RETRY_STATUSES = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

/**
 * OpenAI-compatible chat completions provider (/chat/completions).
 */
export const openaiProvider = {
  name: 'openai',
  preview: false,
  defaultModel: '',
  validateConfig(config) {
    const out = [];
    if (!/^https:\/\//.test(config.baseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(config.baseUrl)) {
      out.push('AI_BASE_URL must be an https:// address');
    }
    if (!config.apiKey) out.push('AI_API_KEY is empty');
    if (!config.model) out.push('AI_MODEL is empty');
    return out;
  },
  createCaller(config, { fetch, sleep, now }) {
    async function attempt(body) {
      let response;
      try {
        response = await fetch(`${config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(config.timeoutMs),
        });
      } catch (e) {
        return { retry: true, why: e?.name === 'TimeoutError' ? 'timeout' : 'network' };
      }

      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (!response.ok) return { retry: RETRY_STATUSES.has(response.status), why: `http ${response.status}` };

      const choice = data?.choices?.[0];
      const message = choice?.message;
      const u = data?.usage || {};
      const usage = {
        input: u.prompt_tokens ?? 0,
        cached: u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0,
        output: u.completion_tokens ?? 0,
        ...(typeof u.cost === 'number' ? { cost: u.cost } : {}),
      };

      if (message?.refusal) return { why: 'refusal', usage };
      if (choice?.finish_reason && choice.finish_reason !== 'stop') {
        return { why: `stopped: ${choice.finish_reason}`, usage };
      }

      const text = typeof message?.content === 'string'
        ? message.content
        : Array.isArray(message?.content)
          ? message.content.map((c) => c?.text || '').join('')
          : '';

      try {
        return { ok: true, json: JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')), usage };
      } catch {
        return { why: 'not json', usage };
      }
    }

    return async function callOpenAi({ system, problemBlock, requestBlock, schema, maxOutputTokens }) {
      const t0 = now();
      const body = {
        model: config.model,
        // Keep the unchanging prefix first so provider prefix caches can reuse it.
        messages: [
          { role: 'system', content: `${system}\n\n${problemBlock}` },
          { role: 'user', content: requestBlock },
        ],
        response_format: config.jsonMode === 'schema'
          ? { type: 'json_schema', json_schema: { name: 'review', strict: true, schema } }
          : { type: 'json_object' },
        [config.tokensParam]: maxOutputTokens || config.maxOutputTokens,
        ...config.extraBody,
      };
      let result = await attempt(body);
      if (result.retry) {
        await sleep(1_000);
        result = await attempt(body);
      }
      return {
        ok: !!result.ok,
        json: result.json,
        usage: result.usage || null,
        ms: now() - t0,
        ...(result.ok ? {} : { why: result.why }),
      };
    };
  },
};
