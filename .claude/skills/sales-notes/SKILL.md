---
name: sales-notes
description: "Notes on this repository's Ledger module: Sales (id sales, schema mod_sales), invoices, quotes, estimates and credit memos with GST and other sales taxes, customers (in Ledger's shared entities), sales categories tracked to revenue accounts, billable costs, projects, payments and deposit matching, PDFs filed in Ledger's Documents and emailed through Ledger's mailbox, posting invoices and payments to the books. Use together with claudeskills:ledger-module for any change to this repository's module code, manifest, migrations, UI or releases."
---

# Sales module: what is specific to it

Use the general `claudeskills:ledger-module` skill for Ledger-module work in
general (push and release rules, the module API, checks); this file adds
only what is specific to this module.

## Checks and tests

```sh
npm test                      # node --test test/*.test.mjs, no database needed
(pg_isready || service postgresql start) >/dev/null
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres \
  sh scripts/check.sh         # Ledger's checker on this repo; add --serve 8098 to keep it running
```

- `scripts/check.sh` finds a Ledger checkout (`$LEDGER_DIR`, `../Accounting`,
  `../Bookeeping`, `../ledger`, or a shallow clone in
  `${TMPDIR:-/tmp}/ledger-for-modules`) and runs its checker,
  `tools/modules/check-module.ts` (older Ledgers:
  `.claude/skills/ledger-module/scripts/check-module.ts`).
- `package.json` exists only for running tests: Sales has no dependencies
  and is installed as-is.
- Unit tests are `test/*.test.mjs` on the stand-in Ledger in `test/fake.mjs`
  (`fakeBooks()`: in-memory books). Keep both Ledger paths covered where a
  feature is feature-detected (see receivables and tags below).

## Releasing

- Bump `version` in `ledger-module.json` and note the change in the
  README; `.github/workflows/release.yml` tags `v<version>` and makes the
  Release on a push to `main` that changes the manifest.

## This module: Sales (`id: sales`, schema `mod_sales`)

Invoices, quotes and estimates with GST and other sales taxes, customers,
and sales categories that map to revenue accounts; PDFs; posts invoices and
payments to the books.

- Layout: `server.mjs` registers the route files in `server/` (`catalog`,
  `customers`, `documents`, `email`, `settings`, `search`, `dashboard`,
  `move-settings`, `common`, `tags`, `payments`, `projects`, `root`,
  `receivables`); `lib/` has `money.mjs`, `pdf.mjs` (PDF
  generation, no dependencies) and `mail.mjs` (its own SMTP client). Tests:
  `test/*.test.mjs` (`npm test`), with the stand-in Ledger in `test/fake.mjs`.
- The manifest asks for `"ledger": ">=0.35.4"`; the floor of what Sales
  relies on without feature detection is 0.27.0 (the one file store, file
  tags, extracted data). Newer `ctx` features (customers' own accounts,
  linked entries, shared tags) are feature-detected so `"ledger"` stays
  lower; keep it that way.
- Account codes live only where Ledger renumbers
  them: settings keys with "account" (`receivable_account_cad`, …) and text
  columns ending `_account` (`taxes.cad_payable_account`,
  `categories.cad_revenue_account`, and the USD ones). The API still shows
  `accounts: { CAD, USD }`, built in SQL (`h.TAX_ACCOUNTS`,
  `h.CATEGORY_ACCOUNTS`) and written with `h.accountColumns()`. Never put a
  code in JSON or cache one.
- Receivables are tracked by the customer's own account (0.23.0, Ledger
  0.31.0, feature-detected: `typeof ctx.entities?.account === "function"`,
  so `"ledger"` stays lower; `server/receivables.mjs`). Never compare a
  posted line's account code with the receivable setting; a receivable
  account is `isReceivable(a)`: `a.kind === "receivable" ||
  a.entity?.role === "customer"`.
  - `receivable.forNew(doc, s)` → `{ code, own }`: what a new invoice
    debits. The customer's own account (`ctx.entities.account(entity,
    "customer", currency)`, asked each time, never stored) when the
    receivable setting is empty or names an account Ledger tagged
    (`s.accounts[cur].receivable_tagged`, worked out in `loadSettings()`
    from `listAccounts()`); with no tagged account at all Ledger makes one.
    A chosen account that is NOT tagged is kept as chosen (one account for
    all customers, entries tagged `customer` as before; the README says
    so). No entity, an entity that isn't a customer, or an older Ledger:
    the receivables account. An inactive entity still gets its own account;
    the entry then carries no `entity_id` (`entityOf()`).
  - `receivable.ofInvoice(doc, s)`: where a payment is credited, the
    account the invoice's receivable line sits in now, read from its entry
    (the debit with memo `Invoice <number>`): Ledger's update moved old
    invoices' lines into customers' accounts, a person may move one, the
    setting may have changed. `recordPayment` ("bank") and deposit matching
    (`docs.receivableOf(id)`) use it. Voids and removed payments reverse
    the entry, which mirrors its accounts.
  - Deposit matching (`postingFor` in `payments.mjs`): credited to the
    invoice's account, or to any customer's own account → nothing posted;
    otherwise one entry moves it to the invoice's account. A deposit
    sitting in the tagged Accounts receivable (no customer) is moved with
    `plain: true`: the entry is posted WITHOUT `entity_id`, because Ledger
    routes every line in the tagged account of an entry with a customer to
    that customer's account, and both lines would land in the same place.
  - The `customer` tag: an invoice posted to the customer's own account
    gets none; `issueInvoice` writes `customer:<entity id>` straight into
    `documents.entry_tags` (what Sales knows the entry to say), so
    `tags.sync()` has nothing to set. Ledger's migration deleted the tags
    of old invoices and moved their lines; their `entry_tags` still say
    `customer:<id>`, which is still true, so nothing is re-added or
    removed. Where `entry_tags` lacks it, the sync's `ctx.tags.set(entry,
    "customer", { entity_id })` makes Ledger move a line left in Accounts
    receivable into the customer's account (or keep a real tag when the
    entry has no such line: an untagged account of the user's own, an older
    Ledger). Don't add code that expects a stored customer tag
    (`ctx.tags.of` returns it with `id: 0` and `account_code`).
  - `GET /customers/:id` returns `ledger_owed` (`entity.accounts[]`,
    `owed_cents` per currency; null on an older Ledger), shown as "Owed in
    the books" next to Sales' own "Outstanding". Accounts with `entity`
    are left out of `GET /accounts`, refused by `checkAccount()` and never
    read for billable costs.
  - Tests: `test/receivables.test.mjs` on `fakeBooks()` in `test/fake.mjs`
    (in-memory books: `own: true` is Ledger ≥ 0.31.0, `own: false` an older
    one, `update()` plays Ledger's migration). Keep both paths covered.
- Billable items: Sales' own clearing account (`ctx.ledger.clearingAccount`,
  key `billable_costs`, "Billable costs to recharge", asset, one per
  currency; Ledger ≥ 0.20.0) is always looked in, plus the optional
  settings `billable_account_1`…`_5` (account pickers, Ledger renumbers
  them). Never store the clearing code: `billable.clearing(cur)` asks each
  time; `makeClearingAccounts()` creates them at startup for the currencies
  in use. `server/billable.mjs` pages through
  `ctx.ledger.listJournalEntries({ accountCode })` for each account, keeps
  lines with a positive debit whose entry's entity is the customer's
  (skipping reversed entries and reversals), marks clearing ones
  `clearing: true`, and drops lines already billed
  (`document_lines.billed_ledger_line_ids` on invoices that aren't void).
  `postingLines()` credits the clearing account with the cost of billed
  clearing items and puts the rest of the line (markup, or a discount as a
  debit) on revenue, so the clearing account returns to zero; voiding
  reverses it. `GET /customers/:id/billable?currency=&invoice=` lists them;
  saving an invoice re-checks every billed id (409 if taken). Duplicating
  or converting never copies billed ids.
- Credit memos (0.20.0): `server/credit-memos.mjs`, table `credit_memos`
  (number `CM-` from `settings.next_credit_memo_number`). Creating one posts
  at once (needs posting on): Dr the category's revenue (or the default) /
  Cr Sales' second clearing account (`billable.credits(cur)`, key
  `customer_credits`, "Customer credits to apply", liability), with the
  customer's entity and the link `credit-memo:<id>`; `ledger_line_id` keeps
  the clearing line. `billable.forCustomer` also looks in that account and
  returns its credit lines as items with `credit: true`, `clearing: true`
  and a negative `amount_cents` (never as project costs). `postingLines()`
  clears each billed clearing item into its own account (`it.account_code`),
  so a credit is debited back out. "Applied" is worked out (an invoice that
  isn't void bills `ledger_line_id`), not stored; only an unapplied memo can
  be voided (reverses its entry) or edited (`PUT /credit-memos/:id`, 0.20.2:
  claims the row as "posting", posts the corrected entry, then reverses the
  old one on the old date; a failed reversal takes the new entry back out;
  the memo keeps its number and gets the new `journal_entry_id` /
  `ledger_line_id`, `edited_at`, `edited_by`). `recover()` also finishes an
  edit cut short: the newest linked entry wins, older ones are reversed. The picker puts each credit on its own
  line with no taxes (`creditLine()` in `ui/app.js`). A new invoice
  (`docForm`, not an existing draft) offers the customer's unapplied
  credits in `applyCreditsDialog()` when the customer is set or the
  currency changes, once per customer + currency. `recover()` finishes or drops memos left in
  "posting"; root deletes via `DELETE /root/credit-memos/:id`.
- Shared tags (Ledger 0.23.0; still feature-detected with `if (ctx.tags)`,
  which the unit tests rely on): `server/tags.mjs`. `tags.sync(did?)`
  compares, in SQL, what each issued invoice's entry should carry
  (`customer:<entity id>`, `billed`, `paid`, `overdue`; void: only the
  customer; on Ledger ≥ 0.31.0 the account says who the customer is, see
  the receivables bullet) with `documents.entry_tags` (what Sales knows to be on it) and
  calls `ctx.tags.set` / `remove` only for the difference; it runs for one
  invoice right after issue, payment, payment removal and void, and for
  all of them in the dashboard sync (startup, hourly, after any change),
  which is also the backfill. Billable items: `documents.billed_entry_ids`
  (NULL = not worked out) holds the source entries tagged `billed`; void
  removes the tag unless another issued invoice bills the same entry.
  `tags.listen()` follows `ctx.tags.onChange` (not Sales' own changes):
  it runs once, in the organization the change was made in (Ledger calls
  the listener inside it; entry ids are per organization, so never wrap it
  in `ctx.orgs.forEach`).
  "paid" set on an open invoice's entry sets `documents.paid_by_tag`
  (status stays `open`, no payment, nothing posted; shown as "paid (tagged
  in Ledger)" and left out of open/overdue lists, totals, reminders and
  payment matching), removed clears it. Every query that means "owed"
  says `status = 'open' AND NOT paid_by_tag`. Never post in reaction to a
  tag. Root deletes don't touch tags.
- Projects (0.17.0): `server/projects.mjs`, Sales' own grouping (nothing in
  the chart of accounts). `projects` (one customer each, active/closed,
  name unique per customer), `documents.project_id` (same customer; a new
  document only on an active project; convert keeps it, duplicate keeps an
  active one) and `project_costs` (a billable cost's Ledger journal line
  assigned to a project; `billable.forCustomer` returns `project_id` and
  `project_name` on each item). Totals per currency are worked out in SQL
  (quoted: quotes/estimates not declined; paid counts an invoice tagged paid
  in full). A project with documents can only be closed, except in root
  mode (`DELETE /root/projects/:id`).
- Billable items carry their entry's tags (`tags`, labels like "vendor:
  Hydro One", without the customer's own customer tag); the picker filters
  by tag and date range in the browser, and adds only shown, ticked items.
- Billable items also carry their entry's rate items (`rates`, from the
  tag "rate" on `e.tags`, `rateItems()` in `billable.mjs`; "rate" is left
  out of `tags`). The picker's "Use item tags" makes one invoice line per
  rate item: `document_lines.rate_tag_id` names the item, and several lines
  may then bill the same journal line (`billable.check` allows it only with
  distinct rate ids; `postingLines()` clears the cost once). A billed line
  without a rate item gets a "Description from a tag…" dropdown of its
  costs' tags (the form looks them up for saved drafts).
- Billable costs carry Ledger tags: "billed" while an issued invoice bills
  them, and "paid" while that invoice is paid (`documents.paid_entry_ids`,
  `syncBillablePaid()` in `tags.mjs`). Sales only takes off a tag it set
  itself, and not while another invoice still holds the entry.
- Linked entries (Ledger 0.28.0, feature-detected: `ctx.ledger.relateEntries`,
  so `"ledger"` stays lower): `syncRelated()` in `tags.mjs`, run after
  `syncBillable()`. An issued invoice's entry is linked to
  `billed_entry_ids` (billed costs, applied credit memos) with
  `relateEntries`, kept in `documents.related_entry_ids` (NULL: not worked
  out, which is also the backfill); void unlinks. Payments, matched
  deposits and reversals need no link: they share `invoice:<id>`, which
  Ledger already shows together.
- Root mode (Ledger 0.21.1): `server/root.mjs`. With `req.user.root`,
  `DELETE /root/documents/:id`, `PATCH /root/documents/:id` (listed columns
  only), `DELETE /root/payments/:id` (and the invoice's paid_cents/status
  brought in line) and `DELETE /root/customers/:id` go through
  `ctx.root.remove` / `ctx.root.update` only, rows that hang off first
  (lines, payments, email log; other documents' source_id/converted_id set
  to null), never posting or reversing entries. `ctx.root.onCheck` reports
  issued documents with no lines, paid_cents that don't match payments, and
  invoice statuses that don't match what's paid (Ledger prefixes "Sales:").
  `GET /settings` returns `root`; the page shows red **Root** controls only
  then.
- Account pickers (`GET /accounts`) leave out hidden accounts and Ledger's
  own (`module_id` "ledger", its Unreconciled account); applying a deposit
  refuses to post to one of Ledger's accounts, and billable costs never
  look in them.
- A person can change the amounts of an entry Sales posted (Ledger 0.19.5,
  `amended: true`). `entryChanges()` in `documents.mjs` compares each
  posted entry (invoice, payments) with what Sales posted and returns
  `entry_changes`; the invoice page warns. Sales never rewrites either.
- PDFs: `filePdf()` in `documents.mjs` files a
  document's PDF in Ledger's Documents (`ctx.documents.ensure`, origin
  "created", kind "invoice" or "other", with the customer's entity) when an
  invoice is issued and whenever a document is emailed, keeps the id in
  `documents.pdf_document_id`, and removes the one it replaces: one stored
  PDF per document. `ensure` gives back the document that already holds the
  same bytes (never parse a 409). It never fails the caller. `getDocument()`
  returns `pdf_url` only if the stored document still exists (a restore or a
  person may have removed it). Downloads are still rendered on request.
- What the filed PDF says (Ledger 0.27.0). `saveFileData()` saves
  `extractionOf(doc)` with it (`ctx.documents.setExtracted`, `replace:
  true`): the shared keys `type`, `customer`, `entity_id`, `number`, `date`,
  `due_date`, `currency`, `subtotal_cents`, `tax_cents`, `total_cents`,
  `items`, plus `sales: { id, kind, status }`. Sales made the file, so this
  is not AI output and needs no approval. `documents.file_data_status` is
  the status last saved there (NULL: nothing saved with the current PDF);
  `syncFileData()` in `tags.mjs` merges only `sales` when the status moved
  on, and saves the whole of it for issued invoices that have none (filed by
  an older version, or cleared by a person). A quote or estimate may have
  been edited since it was filed, so its data is only saved when it is
  filed again.
- File tags (`ctx.documents.tags`), in `tags.mjs` next to the entry tags and
  mirroring them: `syncFiles(did?)` compares what an invoice's PDF should
  carry (`billed` while open or paid, `paid`, `overdue`; nothing when void
  or a draft) with `documents.file_tags` and calls `set` / `remove` for the
  difference; it runs inside `tags.sync()` and right after a PDF is filed.
  No customer tag on files: that is the document's `entity_id`. A PDF
  deleted in Ledger (404) clears `pdf_document_id`. `listen()` follows
  `ctx.documents.tags.onChange` with the same `follow()` statement as for
  entries, keyed by `pdf_document_id`: "paid" on an open invoice's PDF sets
  `paid_by_tag`, the next sync then tags the entry too, and the other way
  round, so both always say the same.
- Customers live in Ledger's shared entities:
  `server/customer-store.mjs` adds, updates, adopts and moves them.
  `customers.entity_id` points at the entity, which holds name, email,
  phone, address and notes; Sales' row keeps company, cc_emails, tax_id,
  currency, terms_days, tax_ids and archived. Read customers through
  `h.CUSTOMERS` (a derived table joining `public.entities`, read-only),
  never `T("customers")` alone; write contact details with
  `ctx.entities`. Rows from before 0.7.0 (`entity_id` NULL, also what the
  QuickBooks converter writes) keep their own details until a person
  approves the move (`/customers/move`, to-do `customers-move`). `adopt()`
  gives customer entities added elsewhere a Sales row. Entries carry
  `entity_id` when the entity is active (`entityOf()` in `documents.mjs`).
  Customer names are unique, as in Ledger's list.
- Account dropdowns show sub-accounts under their parent (`accountTree()`
  in `ui/app.js`, Ledger ≥ 0.15.0).
- A restore (Ledger ≥ 0.14.0) replaces Sales' tables and Ledger's entities
  together; Sales keeps nothing in memory that must match them.
- Import from CSV: `csvImport()` in
  `server/imports.mjs` calls `ctx.imports.provide` with the customer fields;
  the dry run reports bad rows as `errors` (they block the import) and skips
  names or emails already in Sales, or repeated, saying so in `summary`. The
  real run inserts in one statement that never doubles a name.
- Sales keeps no other files, so it doesn't use `ctx.storage` and has no
  `bytea` columns.
- Customer lists: the manifest accepts `customer`
  files; `server/imports.mjs` reads them with `lib/csv.mjs` (the same rules
  as Ledger's reader, so `meta.header_row` lines up), previews who's new,
  existing or repeated, and adds only the rows a person ticks, then marks the
  file done or rejected. The dashboard to-do is `customer-imports`.
- Account dropdowns (`accountSelect()` in `ui/app.js`) end with
  "+ New account…" (`newAccount()`, the `ledger-new-account` message).
- Backups copy module tables to CSV (Ledger 0.13.0): keep secrets out of
  tables. `move-settings.mjs` clears the old table's `smtp_password` once
  it's copied.
- Every entry Sales posts carries the link
  `invoice:<id>` ("Invoice INV-1 · Acme", opening `/apps/sales?open=invoices/<id>`);
  reversals and matched bank deposits get it with `linkJournalEntry`
  (`linkEntry()` in `documents.mjs`, which logs instead of failing), and a
  removed matched payment unlinks its deposit.
- Settings are the manifest's `settings.fields`
  (Ledger's form under Settings → Sales), read through `loadSettings()` in
  `server/common.mjs`. The page is split into Ledger's settings tabs
  (`settings.tabs` in the manifest, Ledger 0.19.6): Business, Accounts and
  Email hold form fields (each field names its tab); Invoices, Quotes,
  Estimates and Taxes, and the email check on the Email tab, are pages of
  ours, `ui/settings-*.html`, each a shell for one section of `setupView()`
  in `ui/app.js` (`data-section`). A new setting goes on the tab it belongs
  to; don't draw a tab strip of our own.
- Invoice, quote and estimate settings (prefix, days, printed terms, email
  subject and message) are in Sales' own `document_settings` table, one row
  per kind, edited on the Invoices / Quotes / Estimates tabs
  (`GET /document-settings`, admin-only `PUT /document-settings/:kind`, which
  also sets the next number).
  `loadSettings()` still returns them under the old keys (`invoice_prefix`,
  `quote_valid_days`, `estimate_email_subject`, …). `copyDocumentSettings()`
  copied each organization's values from Ledger's stored form (read from
  `public.module_settings`, since the fields left the manifest) once at
  startup in 0.11.0. The module's
  own `settings` table now only keeps the running numbers; values from
  before 0.2.0 are copied into Ledger's form once (`move-settings.mjs`).
- Email: `ctx.mail.send()` (Ledger's mailbox, any provider; an admin allows
  Sales under Settings → Mail). The setting value is still `gmail` for that
  choice. The module's own SMTP client (`lib/mail.mjs`, `email_via: smtp`)
  is kept only so setups from before Ledger had a mailbox keep sending;
  Ledger's rule is no SMTP of a module's own, so don't extend it, and remove
  it once the user agrees.
- Taxes, categories and numbering are admin-only (`requireAdmin`).
- Undoing: `stillInBooks()` in `documents.mjs` looks at an entry before
  void or payment removal reverses it; one a person already reversed, or
  deleted in root mode, is left alone and the record is still undone.
  Ledger's own "not found" error has no status: use `isNotFound()` from
  `common.mjs`.
- A deposit pays at most its amount: `recordPayment` gets
  `matched.cents`, refuses in the recording statement when the payments
  matched to that line would exceed it, and looks again after its own
  payment is committed (two concurrent statements don't see each other),
  stepping back with 409 before anything is posted. Only a debit on a bank
  account from Settings is a deposit.
- Lists (`GET /invoices` …) are paged: `limit` (≤ 500), `offset`, and
  `total` / `has_more` in the answer; the page shows "Show more".
- Payments: `server/payments.mjs` (receive payment over open invoices;
  deposit matching with rules, then `ctx.llm.json` with every answer checked
  against real balances). Matches are stored in `payment_suggestions`
  (pending → applied/rejected, with who decided) and act only when a person
  applies them from the Payments tab, possibly with changed amounts: AI only
  proposes. A rejected deposit isn't suggested again. Both go through `recordPayment` / `deletePayment`
  in `documents.mjs`. A matched deposit is linked (`matched_entry_id`); Sales
  posts only a move from the deposit's credit account to the account the
  invoice's receivable line sits in (see the receivables bullet).
- Interac e-Transfers (0.25.0): `server/etransfers.mjs`, rules in
  `lib/interac.mjs` (pure, tested in `test/etransfers.test.mjs`). Reads
  mail with `ctx.gmail` (search `from:payments.interac.ca after:<epoch>`,
  `raw` for headers, `message` for the body); Ledger needed no change.
  Genuine = one From header at payments.interac.ca, and the TOPMOST
  `Authentication-Results` (Gmail's, authserv `mx.google.com`) says
  spf=pass, a dkim=pass signed by interac.ca, dmarc=pass with
  header.from=payments.interac.ca; never trust results further down (a
  forger can add them). `etransfer_mail` records every message looked at
  (imported, skipped with the reason, outgoing), so none is read twice;
  `etransfer_checks` keeps `last_checked_at` (the next search starts an
  hour before it; a message that failed to read pulls it back) and
  `running_since` (one check at a time). `etransfers` are unapplied
  payments: applied = sum of the Sales payments in `payment_ids` (so a
  removed payment puts it back), status open / applying / dismissed.
  `etransfer_senders` remembers sender name (`senderKey()`) → customer,
  written on every confirm; a name match (`guessCustomer`) is only a
  suggestion. Suggestions (`suggestAllocations`) are worked out per
  customer, oldest transfer first: exact, several invoices, split over
  later transfers, oldest first; never stored. Confirm goes through
  `pay.recordAll` or, when a deposit for the same amount within four days
  is already in the books, `pay.applyDeposit` (no second deposit posted).
  The schedule (`etransfer_check_hours`, default 1) runs only in
  organizations where someone pressed Check for payments once, so books
  sharing one Gmail account don't import the same transfer twice. Dashboard
  to-do `etransfers`.
- Owing (0.25.0): `server/owing.mjs`, `lib/reminder.mjs`. `GET /owing`,
  `GET /owing/:id/reminder` (due within 7 days or overdue). Drafts only:
  the page opens a `mailto:` link or copies it; Sales never sends one.
- Organizations: documents and `ctx.settings` are per organization (Ledger
  ≥ 0.11.1). Background work (dashboard sync, startup recovery, the one-time
  settings copy) runs through `ctx.orgs.forEach`; a change syncs only its
  own organization.
- Search (`ctx.search.provide`) and dashboard items link to
  `/apps/sales?open=<route>`; the page turns `?open=` into its hash route.
  Ledger forwards the query string to the page (0.10.1 and later).
- Known follow-ups:
  - `nav.icon` is `hammer` because the user asked for it; keep it.
