# Meterly

**[Open the live demo](https://bhaveet007.github.io/meterly/)**. It runs in your browser, with sample data and no sign-up.

Usage-based billing for software and AI companies: metering, pricing, invoices and collections. Every line on every bill traces back to the usage events behind it.

All companies, people and amounts in it are fictional sample data. The payment processor is a simulator; there is no card form and no real money.

## What it does

- **Plan designer.** Flat, per-seat, tiered, volume, overage, prepaid credits and minimum commitment. Changing a price prices the sample customers' last billed month again and shows the change in revenue.
- **Metering.** Ingestion is idempotent by event id. Repeated, shuffled and late events produce the same bill as clean delivery.
- **Invoices.** Open a line to see the price steps, the events and what each event added. Issued invoices are frozen; corrections are credit notes or a line on the next invoice. They print to one page.
- **Recovery.** Failed payments are retried after 3, 7, 14 and 21 days, then written off and the account paused. A test clock moves time forward by days or months.
- **Finance.** Movement in contracted revenue, a double-entry ledger, a trial balance per currency, and eight reconciliation checks against separate sources.
- **Webhooks.** Signed in both directions, with retries going out and deduplication coming in.

## How it is built

```
             web/ (React)
                  |
      one request contract (core/api.ts)
         /                        \
 hosted demo                  server version
 web/src/worker.ts            server/app.ts (HTTP + SSE)
         \                        /
        core/host.ts: one command at a time,
        saved before anyone sees the result
                  |
        core/engine.ts: every billing rule
                  |
         /                        \
 IndexedDB (web/src/idb.ts)   PostgreSQL (server/db.ts)
```

`core/` is plain TypeScript with no DOM or Node imports. It never reads a real clock, network or random source, so the same inputs always give the same books.

**The hosted demo runs the backend in your browser. This repository has the server version.** Both use the same `core/`.

## Prices and places

The browser demo starts in the visitor's own country and currency, out of 244 countries and territories. It reads the browser's time zone, then its language, so it needs no permission and sends nothing to a lookup service. The sign-in page has a list to pick another country. Plans, bills, taxes and the ledger use that currency with its real number of decimals (none for yen, three for Kuwaiti dinar). The books balance in all 244.

Amounts are sample prices rounded to a sensible size for each currency, not live exchange rates. The table is in `core/region.ts`.

## Run it

Needs Node 24 or newer.

```
npm install
npm run dev            # browser demo
npm test
npm run typecheck
npm run build          # static files in web/dist

npm run build:server   # the UI for the server version
npm run server         # http://127.0.0.1:8787, data kept in .data/pg
```

Server settings: `PORT`, `METERLY_DATA`, `METERLY_SESSION_SECRET`, `METERLY_PROCESSOR_SECRET`, `METERLY_WEBHOOK_SECRET`, and `METERLY_WEBHOOK_URL` to send real HTTP webhooks. Secrets are random when not set. The processor and webhook secrets are stored with the sample books when they are first created.

## Decisions

- **Money.** Amounts are whole minor units in `bigint`; prices are decimals held as a `bigint` and a power of ten. A line is rounded once, by the plan's rounding rule. USD, EUR, GBP, JPY, INR and KWD have their own number of decimals.
- **Billing in arrears.** A period closes, waits 24 hours for stragglers, then is invoiced. Only prepaid credit packs are charged in advance.
- **Late events.** The whole billed period is priced again, so tiers, volume breaks and commitments come out as if the event had been on time. Only the difference is billed or credited. More usage can cost less with volume prices, which gives a credit note.
- **Changes mid-period.** Seats and plans change on the next hour and are prorated by the hour. A plan change splits usage by event time, and tiers start again on the new plan. Included allowances are not prorated.
- **Credits** burn soonest to expire first, then promotional before paid, then oldest.
- **Two ways to count.** Bills use hourly windows. Explanations walk the raw events one at a time in separate code. The two are compared on screen, in reconciliation and in the tests.
- **Transactions.** A command either saves completely or rolls back in memory and on disk. A version check on each tenant makes two servers or two browser tabs safe on one database: the second to save reloads and tries again.
- **The database keeps its own rules** (`server/migrations`): balanced journal entries checked at commit, frozen invoices and events, append-only ledger, unique event ids, and row-level security per tenant under a role that cannot delete.

## Tests

`npm test` runs 42 tests with `node:test`. They include:

- 150 seeded runs that deliver random usage twice, cleanly and with repeats, shuffling and delays of up to 20 days, and require the same bills;
- 80 seeded runs of 90 random commands each, after which every reconciliation check must pass and invoice numbers must have no gaps;
- PostgreSQL round trip, refusal of bad writes, two servers racing on one database, and a failed write;
- the HTTP server end to end, including restart and signed webhooks to a real local receiver.

The PostgreSQL tests run on **PGlite**, which is PostgreSQL compiled to WebAssembly, running inside Node. It has not been run against a separate PostgreSQL server; that needs a small adapter in `server/db.ts`.

Nine faults were put into the core on purpose, one at a time (for example skipping the duplicate check, or keeping changes after a failed command). The tests caught each one, and the code was restored.

## Limits

- Each tenant's books are held in memory while in use, and a second server reloads them in full when the first has written. That suits a demo or a small seller, not millions of events a day.
- Monthly billing in UTC only. Tax is one rate per customer, added on top.
- Contracted revenue is converted at fixed sample rates. Invoices and ledgers stay in their own currency.
- Sign-in is a role picker for exploring. A real deployment needs real accounts, rate limits and a real payment processor.
- Bad debt is written off including tax; tax relief on it is not handled.

Built by [Bhaveet Kumar](https://bhaveet007.github.io).
