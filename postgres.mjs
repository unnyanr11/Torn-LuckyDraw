import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import pg from 'pg';

// Supabase's PostgreSQL CA is distributed separately from the public web CAs.
// Source: https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt
const supabaseRoot = readFileSync(new URL('./database/supabase-root-2021.pem', import.meta.url), 'utf8');

function boundedInteger(value, fallback, minimum, maximum) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error('Database pool setting must be an integer between ' + minimum + ' and ' + maximum + '.');
  }
  return parsed;
}

export function connectPostgres(connectionString, options = {}) {
  let url;
  try { url = new URL(connectionString); } catch {
    throw new Error('DRAW_DATABASE_URL must be a PostgreSQL connection string.');
  }
  const project = 'qqbjuuxdktkbarcrzxjm';
  const direct = url.hostname === `db.${project}.supabase.co`;
  const pooled = url.hostname.endsWith('.pooler.supabase.com') &&
    decodeURIComponent(url.username).endsWith('.' + project);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || (!direct && !pooled)) {
    throw new Error('Use a connection string for the LuckyDraw Supabase project.');
  }
  for (const parameter of ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert']) {
    url.searchParams.delete(parameter);
  }
  const env = options.env ?? process.env;
  const pool = new pg.Pool({
    connectionString: url.href,
    ssl: { ca: [...tls.getCACertificates('default'), supabaseRoot], rejectUnauthorized: true },
    // Keep serverless pools small; self-hosted deployments can tune these limits.
    max: boundedInteger(env.DATABASE_POOL_MAX, 3, 1, 10),
    idleTimeoutMillis: boundedInteger(env.DATABASE_POOL_IDLE_TIMEOUT_MS, 10000, 1000, 120000),
    connectionTimeoutMillis: boundedInteger(env.DATABASE_POOL_CONNECTION_TIMEOUT_MS, 5000, 1000, 30000),
    statement_timeout: boundedInteger(env.DATABASE_STATEMENT_TIMEOUT_MS, 8000, 1000, 60000),
    application_name: 'torn-lucky-draw',
  });
  pool.on('error', () => console.error('An idle database connection was lost.'));
  return {
    query: pool.query.bind(pool),
    close: () => pool.end(),
    async transaction(run) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const value = await run(client);
        await client.query('COMMIT');
        return value;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
