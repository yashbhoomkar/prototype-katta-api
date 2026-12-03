import { loadEnv } from '../config/env.js';
import { recentFeedback } from '../models/feedbackModel.js';
import { connectDb } from './index.js';

// npm run feedback:report [days]  — summarises recent reader feedback, newest messages last.
// Reads only; prints no secrets (the table holds no IP address).
// Visitors wrote the messages: drop control characters (terminal escape sequences) before printing.
const plain = (s: string | null) =>
  // eslint-disable-next-line no-control-regex
  (s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();

const days = Number(process.argv[2] ?? 7);
if (!Number.isInteger(days) || days < 1 || days > 365) {
  console.error('usage: npm run feedback:report [days 1-365]');
  process.exit(1);
}

const env = loadEnv();
const conn = connectDb(env.DATABASE_URL, 1);
try {
  const { perLesson, messages } = await recentFeedback(conn.db, days, 50);
  console.log(`Feedback in the last ${days} day(s)\n`);
  if (perLesson.length === 0) console.log('None.');
  for (const r of perLesson) console.log(`${String(r.total).padStart(4)}  ${r.kind.padEnd(8)} ${r.course}/${r.lesson}`);
  if (messages.length > 0) console.log('\nMessages (oldest first):');
  for (const m of [...messages].reverse()) {
    const where = plain(m.headingId) ? `${m.course}/${m.lesson}#${plain(m.headingId)}` : `${m.course}/${m.lesson}`;
    console.log(`\n${m.createdAt.toISOString()}  [${m.kind}] ${where}\n  ${plain(m.message).replace(/\s+/g, ' ')}`);
  }
} finally {
  await conn.close();
}
