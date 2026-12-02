import { loadEnv } from '../config/env.js';
import { connectDb } from './index.js';
import { seedSampleCourse } from './sampleContent.js';

// npm run db:seed: adds the sample course to a development database.
// Refuses to run when NODE_ENV is production or DATABASE_URL points at Supabase, so it never
// fills production with samples.
const env = loadEnv();
if (env.NODE_ENV === 'production') {
  console.error('Refusing to seed: NODE_ENV is production. Set NODE_ENV=development in .env for a local database.');
  process.exit(1);
}
// A development .env must never point at the real database: sample lessons are published.
if (new URL(env.DATABASE_URL).hostname.endsWith('.supabase.com') && !process.argv.includes('--force')) {
  console.error('Refusing to seed: DATABASE_URL points at Supabase (production). Use a local Postgres.');
  process.exit(1);
}
const conn = connectDb(env.DATABASE_URL, 1);
try {
  const result = await seedSampleCourse(conn.db);
  console.log(`seeded: ${result.course} (${result.modules} modules, ${result.lessons} lessons)`);
} finally {
  await conn.close();
}
