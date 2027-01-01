# Benchline

Benchline turns a messy bespoke-jewellery enquiry into a checked workshop job, then into an invoice, without anyone retyping it.

It is a portfolio project, built with Claude Code. The studio, customers and enquiries are fictional, and it has not been used by a real business.

## The problem

A bespoke enquiry arrives as free text: an email, an Instagram message, a note from a phone call. The same details then tend to get typed again into a job sheet, a workshop list, customer updates and an invoice. Each copy takes time and can introduce a mistake, and missing details surface late.

That process is my assumption about a typical small studio. The first step in a real one would be to sit with the team and map what actually happens.

## How it works

```
website form (signed webhook) ─┐
pasted email, DM or phone note ┴─> saved ─> read by Claude or rules ─> a person checks and quotes
                                                                          │
      Xero invoice CSV <─ ready <─ quality check <─ setting <─ making <─ design
```

- **Review:** staff see the customer's words beside the filled-in fields. Blanks are highlighted, and one click drafts an email asking for them.
- **Workshop:** each job moves through six stages. Overdue jobs are flagged, and each has a drafted customer update.
- **Invoices:** finished jobs export once, as a CSV in Xero's sales invoice layout.

## Run it

Needs Node 24 or newer.

```bash
npm install
npm run demo    # sample enquiries, at http://127.0.0.1:4300
npm test
npm run eval    # scores the reader against labelled enquiries
```

It starts with keyword rules, so it needs no account. To use Claude:

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
USE_AI=1 npm run demo
```

| Variable | Purpose |
|---|---|
| `USE_AI=1` | Read enquiries with Claude. This sends the customer's message to Anthropic |
| `STAFF_PASSWORD` | Required before `HOST` can be anything but this computer. Put HTTPS in front |
| `WEBHOOK_SECRET` | Turns on `POST /hooks/enquiry` |
| `HOST`, `PORT`, `DB_PATH` | Defaults: `127.0.0.1`, `4300`, `benchline.db` |

The webhook takes `{"id": "unique-id", "message": "..."}` with an `X-Signature` header: the hex HMAC-SHA256 of the body.

## Decisions

- **A person approves every job.** AI fills in the form; it never creates a job, sets a price or sends a message.
- **AI output is checked against the source.** An email, phone number or budget that isn't in the customer's message is removed.
- **AI is optional.** If Claude is down or refuses, keyword rules take over and the enquiry still reaches review.
- **Save first, read second.** An enquiry is stored before processing, so a crash doesn't lose it. Repeated webhooks are ignored.
- **A CSV before an API.** It proves the invoice step without needing access to the accounts. A direct Xero connection comes after the team trusts the output.
- **Few parts to maintain.** One Node process, one SQLite file, two dependencies.

## Measuring it

The header shows the median time from enquiry to job, the share of filled fields that staff kept unchanged, and overdue jobs. To claim time saved, time about ten enquiries done the old way first and compare.

The keyword rules get 50 of 54 fields right on the six sample enquiries. I wrote both the rules and the samples, so that shows the scoring works, not real accuracy. The misses are useful: the rules mistake a price paid to another jeweller for the budget, which is the kind of reading AI is for. Claude has not been scored yet.

## Before real use

- Run the eval on real, anonymised enquiries, with Claude on.
- Import one export into a Xero demo company. The account code (200) and tax rate (15% GST on Income) are Xero's usual NZ defaults; quotes include GST, so choose "tax inclusive".
- Agree how long to keep enquiries, and tell customers about AI processing (Privacy Act 2020).
- Set up backups of the database, and individual logins if you need to know who approved what.
