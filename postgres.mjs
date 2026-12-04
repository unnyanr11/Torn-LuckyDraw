import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import pg from 'pg';

// Supabase's PostgreSQL CA is distributed separately from the public web CAs.
// Source: https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt
const supabaseRoot = readFileSync(new URL('./database/supabase-root-2021.pem', import.meta.url), 'utf8');

export function connectPostgres(connectionString) {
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
  const pool = new pg.Pool({
    connectionString: url.href,
    ssl: { ca: [...tls.getCACertificates('default'), supabaseRoot], rejectUnauthorized: true },
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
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
