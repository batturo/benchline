import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { extract, extractWithRules, removeUngrounded } from '../extract.js';
import { createApp } from '../server.js';
import { openStore } from '../store.js';

const MESSAGE = "My name is Priya Nair. Platinum engagement ring, sapphire, size M, $9,500 by 14 March 2027. priya@example.com";
const auth = { Authorization: `Basic ${Buffer.from('staff:pw').toString('base64')}` };
let server, store, base;

beforeEach(async () => {
  store = openStore(':memory:');
  server = createApp({ store, password: 'pw', webhookSecret: 'shh', read: async (raw, day) => ({ draft: extractWithRules(raw, day), source: 'rules' }) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { server.closeAllConnections(); server.close(); store.close(); });

const post = (path, body, headers = auth) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const overview = async () => (await fetch(`${base}/api/overview`, { headers: auth })).json();
const hook = (body, secret = 'shh') => {
  const text = JSON.stringify(body);
  return fetch(`${base}/hooks/enquiry`, { method: 'POST', headers: { 'X-Signature': createHmac('sha256', secret).update(text).digest('hex') }, body: text });
};

test('an enquiry becomes a job, moves through the workshop and is invoiced once', async () => {
  assert.equal((await post('/api/enquiries', { message: MESSAGE })).status, 202);
  const [e] = (await overview()).review;
  assert.equal(e.draft.budget_nzd, 9500);

  assert.equal((await post(`/api/enquiries/${e.id}/approve`, e.draft)).status, 400, 'a quote is required');
  const job = { ...e.draft, stone: 'blue sapphire', quote_nzd: 9200 };
  const { id } = await (await post(`/api/enquiries/${e.id}/approve`, job)).json();
  assert.equal((await post(`/api/enquiries/${e.id}/approve`, job)).status, 409, 'cannot be approved twice');
  const { metrics } = await overview();
  assert.equal(metrics.fields_filled, 8);
  assert.equal(metrics.fields_kept_pct, 88, 'one of eight filled fields was corrected');

  assert.equal((await post('/api/exports', {})).status, 400, 'nothing finished yet');
  for (const from of ['design', 'making', 'setting', 'quality check']) assert.equal((await post(`/api/jobs/${id}/advance`, { from })).status, 200);
  assert.equal((await post(`/api/jobs/${id}/advance`, { from: 'design' })).status, 409, 'a stale click does nothing');

  const batch = await (await post('/api/exports', {})).json();
  const download = async () => (await fetch(`${base}/api/exports/${batch.id}.csv`, { headers: auth })).text();
  const csv = await download();
  assert.match(csv, /"Priya Nair","priya@example.com","BL-00001".*"9200.00"/);
  assert.equal(await download(), csv, 'a failed download can be repeated');
  assert.equal((await post('/api/exports', {})).status, 400, 'never invoiced twice');
});

test('webhook checks the signature and ignores repeats', async () => {
  assert.equal((await hook({ id: 'a1', message: MESSAGE }, 'wrong')).status, 401);
  assert.deepEqual(await (await hook({ id: 'a1', message: MESSAGE })).json(), { duplicate: false });
  assert.deepEqual(await (await hook({ id: 'a1', message: MESSAGE })).json(), { duplicate: true });
  assert.equal((await overview()).review.length, 1);
});

test('staff pages need the password, and forms from other sites are refused', async () => {
  assert.equal((await fetch(`${base}/api/overview`)).status, 401);
  assert.equal((await fetch(base, { headers: { Authorization: `Basic ${btoa('staff:nope')}` } })).status, 401);
  assert.equal((await post('/api/enquiries', { message: 'x' }, { ...auth, 'Content-Type': 'text/plain' })).status, 415);
});

test('contact details and money the customer never wrote are removed', () => {
  const draft = { ...extractWithRules(MESSAGE, '2026-12-26'), email: 'made@up.com', phone: '021 000 000', budget_nzd: 12000, needed_by: '2027-02-31' };
  const out = removeUngrounded(draft, MESSAGE);
  assert.deepEqual([out.email, out.phone, out.budget_nzd, out.needed_by], [null, null, null, null]);
  assert.equal(removeUngrounded({ ...draft, budget_nzd: 4000 }, 'about $4k').budget_nzd, 4000);
});

test('if the AI fails, the enquiry is still read', async (t) => {
  t.mock.method(console, 'error', () => {});
  process.env.USE_AI = '1';
  t.after(() => delete process.env.USE_AI);
  const r = await extract(MESSAGE, '2026-12-26', async () => { throw new Error('offline'); });
  assert.equal(r.source, 'rules');
  assert.equal(r.draft.customer_name, 'Priya Nair');
});

test('an enquiry saved just before a crash is read on restart', async () => {
  store.addEnquiry(MESSAGE);
  createApp({ store, read: async (raw, day) => ({ draft: extractWithRules(raw, day), source: 'rules' }) });
  await new Promise(setImmediate);
  assert.equal(store.waiting().length, 0);
});

test('spreadsheet formulas in customer text are neutralised', () => {
  const e = store.addEnquiry(MESSAGE);
  const draft = extractWithRules(MESSAGE, '2026-12-26');
  store.saveDraft(e.id, { draft, source: 'rules' });
  const { id } = store.approve(e.id, { ...draft, customer_name: '=HYPERLINK("x")', quote_nzd: 1 });
  for (const s of ['design', 'making', 'setting', 'quality check']) store.advance(id, s);
  assert.match(store.exportCsv(store.createExport().id), /"'=HYPERLINK\(""x""\)"/);
});
