import { connectPostgres } from './postgres.mjs';
import { createRequestHandler } from './server.mjs';

let handler;

export function getLuckyDrawHandler() {
  if (handler) return handler;
  const databaseUrl = process.env.DRAW_DATABASE_URL;
  const domain = process.env.VERCEL_ENV === 'production'
    ? process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL
    : process.env.VERCEL_URL;
  const publicOrigin = process.env.PUBLIC_ORIGIN ?? (domain && 'https://' + domain);
  if (!databaseUrl || !publicOrigin) {
    throw new Error('Missing deployment configuration. Check DRAW_DATABASE_URL and PUBLIC_ORIGIN.');
  }
  const origin = new URL(publicOrigin).origin;
  handler = createRequestHandler({ database: connectPostgres(databaseUrl), origin });
  return handler;
}

export function sendBackendUnavailable(res) {
  res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'Lucky Draw backend is not configured. Check DRAW_DATABASE_URL and PUBLIC_ORIGIN.' }));
}
