import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadServerConfig } from './config/index.js';
import { createApp, contentRoutes, accountRoutes, ACCOUNT_PATHS, practiceRoutes } from './routes/index.js';
import { sendJson } from './utils/response.js';
import { corsHeaders } from './middleware/cors.js';
import { tokenOf } from './utils/request.js';
import { loadContent, buildBodies } from './services/content/store.js';
import { CONTENT_OPEN, OPEN_CONTENT, SIGNIN_REQUIRED } from './services/content/public.js';
import { authConfig, googleVerifier, openAccounts } from './config/auth.js';
import { judgePool } from './workers/judge-pool.js';
import { openPractice } from './repositories/practice.repo.js';
import { aiConfig, configProblems, createClient } from './services/ai/client.js';
import { openAiStore } from './repositories/ai.repo.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const config = loadServerConfig(process.env, root);
const startedAt = Date.now();
const allowedOrigins = new Set([config.allowedOrigin].filter(Boolean));

function healthPayload() {
  return {
    status: 'ok',
    service: packageJson.name,
    version: packageJson.version,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    content: { release: content.release, articles: content.articles.length, practice: content.practice.length },
    auth: auth.enabled ? 'on' : 'off',
    ...(accounts ? { accounts: accounts.health(), ...(accounts.storage() ? { storage: accounts.storage() } : {}) } : {}),
    timestamp: new Date().toISOString(),
  };
}

if (!SIGNIN_REQUIRED) console.log('Sign-in required: no (SIGNIN_REQUIRED=0): every text is served without sign-in.');
if (process.env.OPEN_CONTENT === '1') {
  console.error(OPEN_CONTENT ? 'WARNING: OPEN_CONTENT=1: every text is served without sign-in (local development only).' : 'OPEN_CONTENT is ignored because NODE_ENV=production.');
}

async function signedIn(request) {
  if (CONTENT_OPEN) return true;
  const token = tokenOf(request);
  if (!token || !accounts) return false;
  try { return !!(await accounts.userFor(token)); } catch { return false; }
}

// Content is JSON on disk (repo content/ locally; /var/lib/tech-katta/content/current on the VPS).
// It is validated and loaded at startup; `kill -HUP` reloads it in place.
let content = await loadContent(config.contentDir);
let bodies = buildBodies(content);
console.log(`Content ${content.release}: ${content.articles.length} article(s) from ${config.contentDir}`);
process.on('SIGHUP', async () => {
  try {
    const next = await loadContent(config.contentDir);
    content = next;
    bodies = buildBodies(next);
    console.log(`Content reloaded: ${next.release}`);
  } catch (error) {
    console.error(`Content reload failed; still serving ${content.release}.\n${error.message}`);
  }
});

const auth = authConfig();
const accounts = auth.enabled ? openAccounts({ uri: auth.uri, dbName: auth.dbName, secret: auth.secret }) : null;
const judges = judgePool();

const aiSettings = aiConfig();
const ai = { config: aiSettings, client: createClient(aiSettings), store: accounts ? openAiStore(accounts.db) : null };
const aiProblems = configProblems(aiSettings);
for (const problem of aiProblems) console.error(`Interviewer: ${problem}; every review falls back to the report.`);
if (aiProblems.length) aiSettings.enabled = false;

const handleAccount = accountRoutes({
  enabled: auth.enabled,
  clientId: auth.clientId,
  signInRequired: SIGNIN_REQUIRED,
  accounts,
  labCatalogue: () => content.lab,
  allowedOrigin: config.allowedOrigin,
  secureCookie: auth.secureCookie,
  practiceFor: (slug) => content.articles.find((a) => a.slug === slug && a.practice)?.practice || null,
  articleFor: (slug) => content.articles.find((a) => a.slug === slug && a.practice) || null,
  judgeDesign: (job) => judges.run(job),
  judgeEvidence: (job) => judges.run({ ...job, task: 'evidence' }),
  ai,
  analyticsOrigin: config.analyticsOrigin,
  verify: auth.enabled ? googleVerifier({ clientId: auth.clientId, ...(auth.jwksUrl ? { jwksUrl: auth.jwksUrl } : {}) }) : null,
});

const practiceJudges = judgePool({ size: 1, timeoutMs: 1_000, maxQueue: 50, workerUrl: new URL('./workers/practice-judge.worker.js', import.meta.url) });
practiceJudges.warmUp();
const handlePractice = practiceRoutes({
  problems: () => content.practice,
  accounts,
  store: accounts ? openPractice(accounts.db) : null,
  enabled: auth.enabled,
  allowedOrigin: config.allowedOrigin,
  judge: (job) => practiceJudges.run(job),
  evidence: (job) => practiceJudges.run({ ...job, task: 'evidence' }),
  ai,
});

const contentHandler = contentRoutes({
  getBodies: () => bodies,
  signedIn,
  allowedOrigin: config.allowedOrigin,
});

console.log(`Interviewer: ${aiSettings.enabled ? `on (${aiSettings.provider === 'mock' ? 'mock' : 'provider set'})` : 'off'}`);
console.log(auth.enabled ? `Sign-in: on (database ${auth.dbName})` : `Sign-in: off (missing ${auth.missing.join(', ')})`);
accounts?.warmUp().then(() => accounts.health());

const route = createApp({
  allowedOrigin: config.allowedOrigin,
  content: contentHandler,
  account: handleAccount,
  accountPaths: ACCOUNT_PATHS,
  practice: handlePractice,
  healthPayload,
});

function failed(request, response, error) {
  console.error('Request failed: %s %s\n%s', String(request.method), String(request.url).slice(0, 200), error?.stack || error);
  if (response.headersSent) { response.destroy(); return; }
  try {
    sendJson(request, response, 500, { status: 'error', error: 'internal_error' }, corsHeaders(request, allowedOrigins, { credentials: false }));
  } catch {
    response.destroy();
  }
}

const server = http.createServer({ requestTimeout: 30_000, headersTimeout: 10_000, connectionsCheckingInterval: 2_000 }, (request, response) => {
  try {
    const pending = route(request, response);
    if (pending && typeof pending.then === 'function') pending.then(undefined, (error) => failed(request, response, error));
  } catch (error) {
    failed(request, response, error);
  }
});

server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 1_000;

server.listen(config.port, config.host, () => {
  console.log(`Tech Katta API listening on http://${config.host}:${config.port}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}; shutting down API server.`);
  judges.close();
  practiceJudges.close();
  server.close((error) => {
    if (error) { console.error('HTTP server shutdown failed:', error); process.exitCode = 1; }
    Promise.resolve(accounts?.close()).catch(() => {}).finally(() => process.exit());
  });
  server.closeIdleConnections();
  setTimeout(() => {
    console.error('Graceful shutdown timed out.');
    process.exit(1);
  }, 10_000).unref();
}

process.on('uncaughtException', (error) => { console.error('Uncaught exception, exiting:', error); process.exit(1); });
process.on('unhandledRejection', (error) => { console.error('Unhandled rejection, exiting:', error); process.exit(1); });

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
