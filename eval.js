// Scores each reader against labelled enquiries. Claude runs only with USE_AI=1, because it costs money.
import { readFileSync } from 'node:fs';
import { extractWithClaude, extractWithRules, FIELDS } from './extract.js';

const samples = JSON.parse(readFileSync(new URL('./samples.json', import.meta.url)));
const norm = (v) => (typeof v === 'string' ? v.toLowerCase().replace(/\s+/g, ' ').trim() : v);
// Lenient on wording ("oval sapphire" counts as "sapphire"), strict on null.
const matches = (got, want) => norm(got) === norm(want) || (typeof want === 'string' && typeof got === 'string' && norm(got).includes(norm(want)));

const readers = { rules: extractWithRules, ...(process.env.USE_AI === '1' && { claude: extractWithClaude }) };
for (const [name, read] of Object.entries(readers)) {
  let right = 0;
  for (const [i, s] of samples.entries()) {
    const got = await read(s.message, '2026-12-26');
    for (const f of FIELDS) {
      if (matches(got[f], s.expected[f])) right++;
      else console.log(`  ${name} #${i + 1} ${f}: got ${JSON.stringify(got[f])}, wanted ${JSON.stringify(s.expected[f])}`);
    }
  }
  const total = samples.length * FIELDS.length;
  console.log(`${name}: ${right}/${total} fields (${Math.round((100 * right) / total)}%)`);
}
