import { createServer } from 'node:http';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tornGet } from './torn.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const expiry = 12 * 60 * 60 * 1000;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/draw-invitation.mjs', ['draw-invitation.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
].map(([route, [name, type]]) => [route, [readFileSync(new URL('./public/' + name, import.meta.url)), type]]));

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, 'Send JSON.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new RequestError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw new RequestError(400, 'Invalid JSON.');
}

export async function verifyTornIdentity(key, fetcher = fetch) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9]{16}$/.test(key)) {
    throw new RequestError(400, 'Enter a valid 16-character Torn API key.');
  }
  const [identity, info] = await Promise.all([
    tornGet('/user/basic', key, fetcher),
    tornGet('/key/info', key, fetcher),
  ]);
  const basic = identity.profile ?? identity.basic;
  const id = Number(basic?.id);
  const name = basic?.name;
  if (!Number.isSafeInteger(id) || id <= 0 || id !== Number(info.info?.user?.id) ||
      typeof name !== 'string' || !name.trim() || name.length > 100 ||
      !['Minimal Access', 'Limited Access', 'Full Access', 'Custom'].includes(info.info?.access?.type)) {
    throw new RequestError(401, 'Use a Torn key that verifies your player identity.');
  }
  return { id, name };
}

export function createApp({ database, origin, hostId, verify = verifyTornIdentity }) {
  const db = new DatabaseSync(database);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS campaigns (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
      closes_at INTEGER NOT NULL, drawn_at INTEGER, winner_id INTEGER, winner_name TEXT
    );
    CREATE TABLE IF NOT EXISTS entries (
      campaign_id TEXT NOT NULL REFERENCES campaigns(id), player_id INTEGER NOT NULL,
      player_name TEXT NOT NULL, PRIMARY KEY (campaign_id, player_id)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, player_id INTEGER NOT NULL, player_name TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS login_limits (
      client TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
  `);
  const cookie = 'Path=/; HttpOnly; SameSite=Strict' + (origin.startsWith('https:') ? '; Secure' : '');
  const campaignList = db.prepare(`
    SELECT c.*, (SELECT count(*) FROM entries e WHERE e.campaign_id = c.id) AS entry_count,
      EXISTS(SELECT 1 FROM entries e WHERE e.campaign_id = c.id AND e.player_id = ?) AS entered
    FROM campaigns c ORDER BY (c.id = ?) DESC, c.closes_at DESC LIMIT 100
  `);

  function transaction(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function processDue(now = Date.now()) {
    transaction(() => {
      const due = db.prepare('SELECT id FROM campaigns WHERE drawn_at IS NULL AND closes_at <= ?').all(now);
      const entrants = db.prepare('SELECT player_id, player_name FROM entries WHERE campaign_id = ?');
      const finish = db.prepare('UPDATE campaigns SET drawn_at = ?, winner_id = ?, winner_name = ? WHERE id = ?');
      for (const { id } of due) {
        const players = entrants.all(id);
        const winner = players.length ? players[randomInt(players.length)] : null;
        finish.run(now, winner?.player_id ?? null, winner?.player_name ?? null, id);
      }
    });
  }

  const interval = setInterval(() => {
    try { processDue(); } catch { console.error('Could not process scheduled draws.'); }
  }, 1000).unref();

  const server = createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    try {
      const url = new URL(req.url, origin);
      const { pathname } = url;
      if (req.method === 'GET' && assets.has(pathname)) {
        const [body, type] = assets.get(pathname);
        res.writeHead(200, { 'Content-Type': type });
        return res.end(body);
      }
      if (req.method === 'POST' && req.headers.origin !== origin) {
        throw new RequestError(403, 'Open the draw website to make this request.');
      }
      const now = Date.now();
      const token = /(?:^|;\s*)draw_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      const tokenHash = token ? digest(token) : null;
      const viewer = tokenHash ? db.prepare('SELECT player_id AS id, player_name AS name FROM sessions WHERE token_hash = ? AND expires_at > ?').get(tokenHash, now) : null;

      if (req.method === 'GET' && pathname === '/api/draws') {
        processDue(now);
        return send(200, { viewer, host: viewer?.id === hostId, campaigns: campaignList.all(viewer?.id ?? 0, url.searchParams.get('draw')) });
      }

      if (req.method !== 'POST') throw new RequestError(404, 'Page not found.');
      const body = await readJson(req);
      if (pathname === '/api/login') {
        const client = digest(req.socket.remoteAddress ?? '');
        const allowed = transaction(() => {
          db.prepare('DELETE FROM login_limits WHERE expires_at <= ?').run(now);
          const limit = db.prepare('SELECT attempts FROM login_limits WHERE client = ?').get(client);
          if (limit?.attempts >= 20) return false;
          db.prepare(`INSERT INTO login_limits VALUES (?, 1, ?)
            ON CONFLICT(client) DO UPDATE SET attempts = attempts + 1`).run(client, now + 600_000);
          return true;
        });
        if (!allowed) throw new RequestError(429, 'Too many sign-in attempts. Try again in a few minutes.');
        let player;
        try { player = await verify(body.key); } catch (error) {
          if (error instanceof RequestError) throw error;
          if (error.code != null) throw new RequestError(401, 'Torn could not verify this key.');
          throw new RequestError(503, 'Torn verification is temporarily unavailable.');
        }
        const nextToken = randomBytes(32).toString('hex');
        transaction(() => {
          db.prepare('DELETE FROM sessions WHERE token_hash = ? OR expires_at <= ?').run(tokenHash, now);
          db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(digest(nextToken), player.id, player.name, now + expiry);
        });
        res.setHeader('Set-Cookie', 'draw_session=' + nextToken + '; Max-Age=43200; ' + cookie);
        return send(200, player);
      }

      if (pathname === '/api/logout') {
        if (tokenHash) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
        res.setHeader('Set-Cookie', 'draw_session=; Max-Age=0; ' + cookie);
        return send(200, {});
      }

      if (!viewer) throw new RequestError(401, 'Sign in with your Torn API key first.');
      if (pathname === '/api/draws') {
        if (viewer.id !== hostId) throw new RequestError(403, 'Only the configured host can create draws.');
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const description = typeof body.description === 'string' ? body.description.trim() : '';
        const closesAt = body.closesAt;
        if (!title || title.length > 100 || description.length > 500 ||
            !Number.isSafeInteger(closesAt) || closesAt <= Date.now() || closesAt > 8.64e15) {
          throw new RequestError(400, 'Enter a title and a future closing time.');
        }
        const id = randomUUID();
        db.prepare('INSERT INTO campaigns (id, title, description, closes_at) VALUES (?, ?, ?, ?)').run(id, title, description, closesAt);
        return send(201, { id });
      }

      const match = /^\/api\/draws\/([a-f0-9-]{36})\/enter$/.exec(pathname);
      if (!match) throw new RequestError(404, 'Page not found.');
      const id = match[1];
      transaction(() => {
        const draw = db.prepare('SELECT closes_at, drawn_at FROM campaigns WHERE id = ?').get(id);
        if (!draw) throw new RequestError(404, 'Draw not found.');
        if (db.prepare('SELECT 1 FROM entries WHERE campaign_id = ? AND player_id = ?').get(id, viewer.id)) return;
        if (draw.drawn_at !== null || draw.closes_at <= Date.now()) throw new RequestError(409, 'This draw has closed.');
        if (viewer.id === hostId) throw new RequestError(403, 'Hosts cannot enter their own draws.');
        db.prepare('INSERT INTO entries VALUES (?, ?, ?)').run(id, viewer.id, viewer.name);
      });
      return send(200, { entered: true });
    } catch (error) {
      if (error instanceof RequestError) return send(error.status, { error: error.message });
      console.error('Unexpected request failure.');
      if (!res.headersSent) send(500, { error: 'Something went wrong. Try again.' });
    }
  });
  server.on('close', () => { clearInterval(interval); db.close(); });
  return server;
}
