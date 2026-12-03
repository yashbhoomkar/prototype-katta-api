import { z } from 'zod';

// Every setting the API reads. Checked once at startup, so a missing or wrong value stops the
// process with a clear message instead of failing later. Nothing else reads process.env.
// NODE_ENV defaults to production so a server that forgets to set it never runs in dev mode.
// A line like `GOOGLE_CLIENT_ID=` in .env arrives as an empty string; read it as "not set".
const optional = <T extends z.ZodType>(type: T) => z.preprocess((v) => (v === '' ? undefined : v), type.optional());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5100),
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z
    .string()
    .url()
    .refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgresql:// URL'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  // Website origins: allowed to send the sign-in cookie (CORS), pass the CSRF check, and be a sign-in
  // redirect target. Public content routes allow any origin.
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((v, ctx) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          // Stored the way browsers send Origin (lowercase, no default port, no path), so exact comparison works.
          // A path or trailing slash is dropped rather than rejected, so an old CORS_ORIGINS value still boots.
          const url = URL.canParse(s) ? new URL(s) : null;
          if (!url || !/^https?:$/.test(url.protocol)) {
            ctx.addIssue({
              code: 'custom',
              message: 'must be a comma-separated list of origins like https://katta.cc (CORS_ORIGINS)',
            });
            return z.NEVER;
          }
          const origin = url.origin;
          return origin;
        }),
    ),
  // Sign-in is optional: sign-in answers 503 while any of its settings is missing and the app still starts.
  GOOGLE_CLIENT_ID: optional(z.string()),
  GOOGLE_CLIENT_SECRET: optional(z.string()),
  // Signs the short-lived state cookie of a sign-in attempt.
  AUTH_COOKIE_SECRET: optional(z.string().min(32, 'must be at least 32 characters')),
  // This API's public URL (https://api-v2.katta.cc); the providers redirect back to it.
  API_PUBLIC_URL: optional(
    z
      .string()
      .url()
      .transform((v) => v.replace(/\/+$/, '')),
  ),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Secret that salts the daily IP hash on feedback. Unset means POST /v1/feedback answers 503
  // (never a hash without a salt). Generate one with `openssl rand -hex 32`; never commit it.
  FEEDBACK_SALT: optional(z.string().min(16)),
  APP_VERSION: z.string().default('dev'),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    // Names and reasons only: values are never printed (they may be secrets).
    const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return parsed.data;
}
