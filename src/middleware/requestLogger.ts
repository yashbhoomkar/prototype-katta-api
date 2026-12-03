import { randomUUID } from 'node:crypto';
import { pinoHttp } from 'pino-http';
import { stdSerializers, type Logger } from 'pino';

// Logs every request with a request id (taken from X-Request-Id or generated) and echoes it back.
export function requestLogger(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: (req, res) => {
      const incoming = req.headers['x-request-id'];
      const id = typeof incoming === 'string' && incoming.length <= 100 ? incoming : randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
    // Never log credentials: cookies, or the OAuth code and state in the callback URL and the redirect to the provider.
    redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]', 'res.headers.location'],
    serializers: {
      req: (req: Parameters<typeof stdSerializers.req>[0]) => {
        const out = stdSerializers.req(req);
        // The sign-in callback's query string carries the OAuth code and state: drop it there.
        if (!/^\/v1\/auth\//i.test(out.url ?? '')) return out;
        return { ...out, query: undefined, url: out.url!.replace(/\?.*$/, '?…') };
      },
    },
    autoLogging: { ignore: (req) => req.url === '/health' },
  });
}
