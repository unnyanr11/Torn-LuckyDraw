import { createApp } from './server.mjs';

const port = Number(process.env.PORT ?? 3000);
const origin = new URL(process.env.PUBLIC_ORIGIN ?? `http://localhost:${port}`).origin;
const hostId = Number(process.env.DRAW_HOST_TORN_ID);
if (!Number.isSafeInteger(hostId) || hostId <= 0) throw new Error('Set DRAW_HOST_TORN_ID to your Torn player ID.');
createApp({ database: process.env.DRAW_DB ?? 'draws.sqlite', origin, hostId })
  .listen(port, () => console.log('Torn Lucky Draw listening on port', port));
