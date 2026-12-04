import { connectPostgres } from '../postgres.mjs';
import { createRequestHandler } from '../server.mjs';

let handler;
export default async function handle(req, res) {
  if (!handler) {
    try {
      const databaseUrl = process.env.DRAW_DATABASE_URL;
      const domain = process.env.VERCEL_ENV === 'production'
        ? process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL
        : process.env.VERCEL_URL;
      const publicOrigin = process.env.PUBLIC_ORIGIN ?? (domain && 'https://' + domain);
      if (!databaseUrl || !publicOrigin) {
        throw new Error('Missing deployment configuration.');
      }
      const origin = new URL(publicOrigin).origin;
      handler = createRequestHandler({ database: connectPostgres(databaseUrl), origin });
    } catch {
      console.error('Lucky Draw configuration is invalid. Check DRAW_DATABASE_URL and PUBLIC_ORIGIN.');
      res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ error: 'Lucky Draw setup is incomplete.' }));
    }
  }
  return handler(req, res);
}
