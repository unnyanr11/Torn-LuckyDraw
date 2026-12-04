import pg from 'pg';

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
    ssl: { rejectUnauthorized: true },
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
