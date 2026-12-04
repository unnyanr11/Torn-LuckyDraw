import { connectPostgres } from './postgres.mjs';
import { createApp } from './server.mjs';

const port = Number(process.env.PORT ?? 3000);
const origin = new URL(process.env.PUBLIC_ORIGIN ?? `http://localhost:${port}`).origin;
if (!process.env.DRAW_DATABASE_URL) throw new Error('Set DRAW_DATABASE_URL for the LuckyDraw Supabase project.');
const database = connectPostgres(process.env.DRAW_DATABASE_URL);
try {
  await database.query('SELECT creator_id FROM torn_lucky_draw.campaigns LIMIT 0');
} catch {
  await database.close();
  throw new Error('Could not connect to LuckyDraw or find its database schema. Check DRAW_DATABASE_URL and database migrations.');
}
const server = createApp({ database, origin });
server.on('close', () => void database.close());
server.listen(port, () => console.log('Torn Lucky Draw listening on port', port));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
