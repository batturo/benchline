import { createServer } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extract } from './extract.js';
import { localDate, openStore, UserError } from './store.js';

const page = readFileSync(new URL('./public/index.html', import.meta.url));
const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > 100_000) throw new UserError('Request is too large', 413);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
function parseJson(buf) {
  let v;
  try { v = JSON.parse(buf); } catch { throw new UserError('Body must be JSON'); }
  if (!v || typeof v !== 'object') throw new UserError('Body must be a JSON object');
  return v;
}

export function createApp({ store, password, webhookSecret, read = extract }) {
  // The enquiry is saved before this runs, so a crash here loses nothing: startup picks it up again.
  const readEnquiry = async (e) => {
    try { store.saveDraft(e.id, await read(e.raw, localDate(e.received_at))); } catch (err) { console.error(`Enquiry ${e.id}: ${err.message}`); }
  };
  for (const e of store.waiting()) readEnquiry(e);

  async function route(req) {
    const { pathname } = new URL(req.url, 'http://localhost');
    const at = `${req.method} ${pathname}`;

    if (at === 'POST /hooks/enquiry') {
      const body = await readBody(req);
      if (!webhookSecret) throw new UserError('Webhook is not set up', 503);
      const expected = createHmac('sha256', webhookSecret).update(body).digest('hex');
      if (!same(String(req.headers['x-signature'] ?? ''), expected)) throw new UserError('Bad signature', 401);
      const { id, message } = parseJson(body);
      if (typeof id !== 'string' || !id) throw new UserError('id is needed');
      const e = store.addEnquiry(message, id);
      if (e) readEnquiry(e);
      return { status: 202, json: { duplicate: !e } };
    }

    if (password) {
      const given = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
      if (!same(given.slice(given.indexOf(':') + 1), password)) {
        return { status: 401, json: { error: 'Sign in' }, headers: { 'WWW-Authenticate': 'Basic realm="Benchline"' } };
      }
    }

    if (at === 'GET /') return { body: page, type: 'text/html; charset=utf-8' };
    if (at === 'GET /api/overview') return { json: store.overview() };
    const csv = at.match(/^GET \/api\/exports\/(\d+)\.csv$/);
    if (csv) {
      return { body: store.exportCsv(Number(csv[1])), type: 'text/csv; charset=utf-8', headers: { 'Content-Disposition': `attachment; filename="xero-invoices-${csv[1]}.csv"` } };
    }

    if (req.method === 'POST') {
      // Browsers can't send JSON across sites without a preflight, which blocks forged requests.
      if (!req.headers['content-type']?.startsWith('application/json')) throw new UserError('Send JSON', 415);
      const input = parseJson(await readBody(req));
      if (pathname === '/api/enquiries') {
        readEnquiry(store.addEnquiry(input.message));
        return { status: 202, json: {} };
      }
      if (pathname === '/api/exports') return { status: 201, json: store.createExport() };
      const [, kind, id, action] = pathname.match(/^\/api\/(enquiries|jobs)\/(\d+)\/(\w+)$/) ?? [];
      const act = `${kind}/${action}`;
      if (act === 'enquiries/approve') return { status: 201, json: store.approve(Number(id), input) };
      if (act === 'enquiries/dismiss') { store.dismiss(Number(id)); return { json: {} }; }
      if (act === 'jobs/advance') return { json: store.advance(Number(id), input.from) };
    }
    throw new UserError('Not found', 404);
  }

  return createServer(async (req, res) => {
    let r;
    try { r = await route(req); } catch (err) {
      if (!(err instanceof UserError)) console.error(err);
      r = { status: err.status ?? 500, json: { error: err instanceof UserError ? err.message : 'Something went wrong' } };
    }
    res.writeHead(r.status ?? 200, {
      'Content-Type': r.type ?? 'application/json',
      'Content-Security-Policy': "default-src 'self'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      ...r.headers,
    }).end(r.json ? JSON.stringify(r.json) : r.body);
  });
}

if (import.meta.main) {
  const { HOST = '127.0.0.1', PORT = '4300', DB_PATH = 'benchline.db', STAFF_PASSWORD, WEBHOOK_SECRET } = process.env;
  if (HOST !== '127.0.0.1' && !STAFF_PASSWORD) {
    console.error('Set STAFF_PASSWORD before opening Benchline to other machines.');
    process.exit(1);
  }
  createApp({ store: openStore(DB_PATH), password: STAFF_PASSWORD, webhookSecret: WEBHOOK_SECRET })
    .listen(Number(PORT), HOST, () => console.log(`Benchline: http://${HOST}:${PORT} (AI ${process.env.USE_AI === '1' ? 'on' : 'off, using keyword rules'})`));
}
