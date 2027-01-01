import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { FIELDS, isDate } from './extract.js';

export const STAGES = ['design', 'making', 'setting', 'quality check', 'ready', 'collected'];

export class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const optional = z.string().trim().max(200).nullable().transform((s) => s || null);
const Job = z.object({
  customer_name: z.string('Customer name is needed').trim().min(1, 'Customer name is needed').max(200),
  email: z.email('A valid email is needed'),
  phone: optional,
  item: z.string('Piece is needed').trim().min(1, 'Piece is needed').max(200),
  metal: optional,
  stone: optional,
  ring_size: optional,
  budget_nzd: z.number().nonnegative().nullable(),
  needed_by: z.string('Due date is needed').refine(isDate, 'Due date is needed'),
  quote_nzd: z.number('Quote is needed').positive('Quote must be more than zero').max(10_000_000),
});

const now = () => new Date().toISOString();
export const localDate = (iso = now()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date(iso));

// Spreadsheet apps run cells that start with these characters as formulas.
const cell = (v) => {
  const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v);
  return `"${s.replaceAll('"', '""')}"`;
};

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS enquiries (
      id INTEGER PRIMARY KEY, external_id TEXT UNIQUE, received_at TEXT NOT NULL, raw TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new', draft TEXT, source TEXT, reviewed_at TEXT, corrected INTEGER);
    CREATE TABLE IF NOT EXISTS exports (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, enquiry_id INTEGER NOT NULL UNIQUE REFERENCES enquiries(id),
      details TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'design', export_id INTEGER REFERENCES exports(id));
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id), at TEXT NOT NULL, stage TEXT NOT NULL);
  `);

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const enquiry = (id) => db.prepare('SELECT * FROM enquiries WHERE id = ?').get(id);
  const toJob = (r) => ({ id: r.id, stage: r.stage, exported: r.export_id !== null, ...JSON.parse(r.details) });

  return {
    close: () => db.close(),

    addEnquiry(raw, externalId = null, receivedAt = now()) {
      if (typeof raw !== 'string' || !raw.trim()) throw new UserError('Enquiry text is empty');
      if (raw.length > 20_000) throw new UserError('Enquiry is too long');
      const { changes, lastInsertRowid } = db
        .prepare('INSERT INTO enquiries (external_id, received_at, raw) VALUES (?, ?, ?) ON CONFLICT (external_id) DO NOTHING')
        .run(externalId, receivedAt, raw.trim());
      return changes ? enquiry(lastInsertRowid) : null;
    },

    waiting: () => db.prepare("SELECT * FROM enquiries WHERE status = 'new'").all(),

    saveDraft(id, { draft, source }) {
      db.prepare("UPDATE enquiries SET draft = ?, source = ?, status = 'review' WHERE id = ? AND status = 'new'")
        .run(JSON.stringify(draft), source, id);
    },

    approve(id, input) {
      const parsed = Job.safeParse(input);
      if (!parsed.success) throw new UserError(parsed.error.issues[0].message);
      return tx(() => {
        const e = enquiry(id);
        if (e?.status !== 'review') throw new UserError('This enquiry is no longer waiting for review', 409);
        const draft = JSON.parse(e.draft);
        // Only values the draft got wrong count; blanks filled in later were never claims.
        const corrected = FIELDS.filter((f) => draft[f] !== null && draft[f] !== parsed.data[f]).length;
        db.prepare("UPDATE enquiries SET status = 'approved', reviewed_at = ?, corrected = ? WHERE id = ?").run(now(), corrected, id);
        const jobId = db.prepare('INSERT INTO jobs (enquiry_id, details) VALUES (?, ?)').run(id, JSON.stringify(parsed.data)).lastInsertRowid;
        db.prepare('INSERT INTO events (job_id, at, stage) VALUES (?, ?, ?)').run(jobId, now(), 'design');
        return { id: jobId };
      });
    },

    dismiss(id) {
      const r = db.prepare("UPDATE enquiries SET status = 'dismissed', reviewed_at = ? WHERE id = ? AND status = 'review'").run(now(), id);
      if (!r.changes) throw new UserError('This enquiry is no longer waiting for review', 409);
    },

    // The caller says which stage it saw, so two people clicking at once can't skip a stage.
    advance(id, from) {
      const next = STAGES[STAGES.indexOf(from) + 1];
      if (!STAGES.includes(from) || !next) throw new UserError('That job has no next stage');
      return tx(() => {
        const r = db.prepare('UPDATE jobs SET stage = ? WHERE id = ? AND stage = ?').run(next, id, from);
        if (!r.changes) throw new UserError('Someone else has already moved this job', 409);
        db.prepare('INSERT INTO events (job_id, at, stage) VALUES (?, ?, ?)').run(id, now(), next);
        return { stage: next };
      });
    },

    createExport: () => tx(() => {
      const where = "stage IN ('ready', 'collected') AND export_id IS NULL";
      const { n } = db.prepare(`SELECT count(*) n FROM jobs WHERE ${where}`).get();
      if (!n) throw new UserError('No finished jobs are waiting for an invoice');
      const id = db.prepare('INSERT INTO exports (created_at) VALUES (?)').run(now()).lastInsertRowid;
      db.prepare(`UPDATE jobs SET export_id = ? WHERE ${where}`).run(id);
      return { id, count: n };
    }),

    // Safe to download again: the batch and its invoice numbers never change.
    exportCsv(id) {
      const batch = db.prepare('SELECT * FROM exports WHERE id = ?').get(id);
      if (!batch) throw new UserError('Export not found', 404);
      const date = localDate(batch.created_at);
      const rows = db.prepare('SELECT * FROM jobs WHERE export_id = ? ORDER BY id').all(id).map(toJob).map((j) => [
        j.customer_name, j.email, `BL-${String(j.id).padStart(5, '0')}`, date, date,
        [j.item, j.metal, j.stone].filter(Boolean).join(', '), 1, j.quote_nzd.toFixed(2), 200, '15% GST on Income',
      ]);
      const head = ['*ContactName', 'EmailAddress', '*InvoiceNumber', '*InvoiceDate', '*DueDate', '*Description', '*Quantity', '*UnitAmount', '*AccountCode', '*TaxType'];
      return [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
    },

    overview() {
      const reviewed = db.prepare("SELECT * FROM enquiries WHERE status = 'approved'").all();
      const minutes = reviewed.map((e) => (new Date(e.reviewed_at) - new Date(e.received_at)) / 60_000).sort((a, b) => a - b);
      const filled = reviewed.reduce((n, e) => n + Object.values(JSON.parse(e.draft)).filter((v) => v !== null).length, 0);
      const corrected = reviewed.reduce((n, e) => n + e.corrected, 0);
      const jobs = db.prepare('SELECT * FROM jobs ORDER BY id').all().map(toJob);
      const today = localDate();
      return {
        today,
        stages: STAGES,
        reading: db.prepare("SELECT count(*) n FROM enquiries WHERE status = 'new'").get().n,
        review: db.prepare("SELECT * FROM enquiries WHERE status = 'review' ORDER BY received_at").all()
          .map((e) => ({ id: e.id, received_at: e.received_at, raw: e.raw, source: e.source, draft: JSON.parse(e.draft) })),
        jobs,
        metrics: {
          approved: reviewed.length,
          median_minutes_to_job: minutes.length ? Math.round((minutes[(minutes.length - 1) >> 1] + minutes[minutes.length >> 1]) / 2) : null,
          fields_filled: filled,
          fields_kept_pct: filled ? Math.round((100 * (filled - corrected)) / filled) : null,
          overdue: jobs.filter((j) => j.needed_by < today && !['ready', 'collected'].includes(j.stage)).length,
          to_invoice: jobs.filter((j) => ['ready', 'collected'].includes(j.stage) && !j.exported).length,
        },
      };
    },
  };
}
