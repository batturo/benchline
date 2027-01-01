// Fills an empty database with fictional enquiries.
import { readFileSync } from 'node:fs';
import { extractWithRules } from './extract.js';
import { localDate, openStore } from './store.js';

const store = openStore(process.env.DB_PATH ?? 'demo.db');
if (store.overview().review.length || store.overview().jobs.length) process.exit();
for (const [i, { message }] of JSON.parse(readFileSync(new URL('./samples.json', import.meta.url))).entries()) {
  const e = store.addEnquiry(message, `demo-${i}`);
  store.saveDraft(e.id, { draft: extractWithRules(message, localDate()), source: 'rules' });
}
