// Keeps this module's notifications and to-dos on Ledger's dashboard in step
// with the documents: one notification for overdue invoices, a to-do for
// each issued invoice that hasn't been emailed, and a to-do to follow up on
// each sent quote or estimate. Needs a Ledger with ctx.dashboard; on older
// versions it does nothing.
//
// Each organization (Ledger ≥ 0.11.0) has its own documents and
// dashboard. Syncs run outside requests, where Ledger is in the main books,
// so they go through ctx.orgs.forEach: after a change, for the organization
// that changed; hourly and at startup, for all of them.

import { formatMoney, today } from "../lib/money.mjs";
import { KINDS } from "./common.mjs";
import { customerLists } from "./imports.mjs";
import { openLink } from "./search.mjs";

const MAX_ITEMS = 50;
const HOURLY = 60 * 60 * 1000;

export function dashboardSync(ctx, h, tags) {
	const d = ctx.dashboard;
	if (!d && !tags.enabled) return { schedule() {}, start() {} };
	const { T, q, CUSTOMERS } = h;
	let timer = null;
	let running = null;
	// Organizations waiting for a sync; "all" means every one.
	let pending = new Set();

	/** The to-dos that should be open now, by key. */
	async function wantedTodos() {
		const { rows } = await q(
			`SELECT d.id, d.kind, d.number, d.status, d.issue_date::text, d.due_date::text, d.sent_at, c.name AS customer,
			        EXISTS (SELECT 1 FROM ${T("scheduled_sends")} s WHERE s.document_id = d.id AND s.status IN ('pending', 'sending')) AS scheduled
			   FROM ${T("documents")} d JOIN ${CUSTOMERS} c ON c.id = d.customer_id
			  WHERE (d.kind = 'invoice' AND d.status = 'open' AND d.sent_at IS NULL)
			     OR (d.kind <> 'invoice' AND d.status = 'sent')
			  ORDER BY d.due_date, d.id
			  LIMIT ${MAX_ITEMS}`,
		);
		const todos = new Map();
		for (const r of rows) {
			const label = KINDS[r.kind].label.toLowerCase();
			if (r.kind === "invoice") {
				todos.set(`send-${r.id}`, { title: `Send invoice ${r.number} to ${r.customer}`.slice(0, 200), body: r.scheduled ? "Issued, and scheduled to be emailed." : "Issued but not emailed yet.", due: r.issue_date, link: openLink(`invoices/${r.id}`) });
			} else {
				todos.set(`follow-up-${r.id}`, { title: `Follow up on ${label} ${r.number} for ${r.customer}`.slice(0, 200), body: `Valid until ${r.due_date}.`, due: r.due_date, link: openLink(`${KINDS[r.kind].plural}/${r.id}`) });
			}
		}
		// AI and rule matches wait for a person to review them.
		const suggestions = await q(`SELECT count(*)::int AS n FROM ${T("payment_suggestions")} WHERE status = 'pending'`);
		const n = suggestions.rows[0]?.n ?? 0;
		if (n > 0) {
			todos.set("payment-suggestions", {
				title: `${n} payment suggestion${n === 1 ? "" : "s"} to review`,
				body: "Bank deposits that may pay open invoices. Nothing is applied until someone approves it.",
				due: null,
				link: openLink("payments"),
			});
		}
		// Scheduled emails that didn't go out wait for a person to look at them.
		const failed = await q(
			`SELECT s.document_id, d.kind, d.number, c.name AS customer, s.error
			   FROM ${T("scheduled_sends")} s JOIN ${T("documents")} d ON d.id = s.document_id JOIN ${CUSTOMERS} c ON c.id = d.customer_id
			  WHERE s.status = 'failed' AND (d.sent_at IS NULL OR d.sent_at < s.finished_at)
			  ORDER BY s.finished_at DESC`,
		);
		if (failed.rows.length > 0) {
			const f = failed.rows[0];
			const one = failed.rows.length === 1;
			todos.set("scheduled-failed", {
				title: (one ? `Scheduled email of ${KINDS[f.kind].label.toLowerCase()} ${f.number} to ${f.customer} failed` : `${failed.rows.length} scheduled emails failed`).slice(0, 200),
				body: (one ? f.error : failed.rows.slice(0, 10).map((r) => `${r.number} – ${r.customer}: ${r.error}`).join("\n")).slice(0, 2000),
				due: null,
				link: openLink(one ? `${KINDS[f.kind].plural}/${f.document_id}` : "scheduled"),
			});
		}
		// Customers from before 0.7.0 wait for a person to approve moving them
		// into Ledger's shared list of customers and vendors.
		const unmoved = await q(`SELECT count(*)::int AS n FROM ${T("customers")} WHERE entity_id IS NULL`);
		const m = unmoved.rows[0]?.n ?? 0;
		if (m > 0) {
			todos.set("customers-move", {
				title: `Move ${m} Sales customer${m === 1 ? "" : "s"} into Ledger's customer list`,
				body: "Ledger now keeps customers and vendors in one list shared by every module. Review the move; nothing changes until you approve it.",
				due: null,
				link: openLink("customers/move"),
			});
		}
		// Customer lists from Ledger's migration wait for someone to choose who to add.
		const lists = (await customerLists(ctx)).filter((f) => f.status === "new" || f.status === "accepted");
		if (lists.length > 0) {
			const f = lists[0];
			todos.set("customer-imports", {
				title: lists.length === 1 ? `Review the customer list from ${f.meta?.source || f.filename}`.slice(0, 200) : `Review ${lists.length} customer lists`,
				body: "Sent by Ledger's migration. Choose who to add as customers; nothing is added until you do.",
				due: null,
				link: openLink(lists.length === 1 ? `customers/import/${f.id}` : "customers"),
			});
		}
		return todos;
	}

	async function syncOverdue() {
		const { rows } = await q(
			`SELECT d.number, d.currency, d.total_cents - d.paid_cents AS due_cents, d.due_date::text, c.name AS customer
			   FROM ${T("documents")} d JOIN ${CUSTOMERS} c ON c.id = d.customer_id
			  WHERE d.kind = 'invoice' AND d.status = 'open' AND NOT d.paid_by_tag AND d.due_date < $1::date
			  ORDER BY d.due_date, d.id`,
			[today()],
		);
		if (rows.length === 0) {
			await d.remove("overdue", "notification");
			return;
		}
		const totals = new Map();
		for (const r of rows) totals.set(r.currency, (totals.get(r.currency) ?? 0n) + BigInt(r.due_cents));
		const lines = rows.slice(0, 20).map((r) => `${r.number} – ${r.customer}, ${formatMoney(r.due_cents, r.currency)} (due ${r.due_date})`);
		if (rows.length > 20) lines.push(`…and ${rows.length - 20} more`);
		await d.notify({
			key: "overdue",
			title: `${rows.length} invoice${rows.length === 1 ? " is" : "s are"} overdue: ${[...totals].map(([cur, c]) => formatMoney(c, cur)).join(", ")}`.slice(0, 200),
			body: lines.join("\n").slice(0, 2000),
			level: "warning",
			link: openLink("invoices?status=overdue"),
		});
	}

	async function syncTodos() {
		const wanted = await wantedTodos();
		const existing = await d.list({ kind: "todo" });
		const byKey = new Map(existing.map((i) => [i.key, i]));
		for (const [key, t] of wanted) {
			const cur = byKey.get(key);
			// Re-post only when something changed, so the dashboard isn't rewritten on every sync.
			if (!cur || cur.closed_at || cur.title !== t.title || cur.body !== t.body || cur.due_date !== t.due || cur.link !== t.link) {
				await d.todo({ key, ...t });
				if (cur?.closed_at) await d.reopen(key);
			}
		}
		// A to-do whose document moved on (emailed, decided, deleted) is done.
		for (const i of existing) {
			if (wanted.has(i.key) || i.closed_at) continue;
			if (/^(send|follow-up)-\d+$/.test(i.key) || i.key === "payment-suggestions" || i.key === "scheduled-failed" || i.key === "customer-imports" || i.key === "customers-move") await d.complete(i.key);
		}
	}

	/** One organization's items (or the only books, before organizations). */
	async function sync(org) {
		// Ledger's shared tags follow the same clock: an invoice past due gets "overdue"
		// here, and invoices from before the tags get theirs on the first run.
		await tags.sync();
		if (!d) return;
		try {
			await syncOverdue();
			await syncTodos();
		} catch (e) {
			ctx.log.warn("dashboard sync failed", { err: e.message, ...(org ? { organization: org.id } : {}) });
		}
	}

	async function syncPending() {
		const targets = pending;
		pending = new Set();
		await ctx.orgs.forEach((org) => (targets.has("all") || targets.has(org.id) ? sync(org) : undefined));
	}

	/** Runs one sync at a time; changes made during a sync are picked up by another run right after. */
	function run() {
		if (running) return;
		running = syncPending()
			.catch((e) => ctx.log.warn("dashboard sync failed", { err: e.message }))
			.finally(() => {
				running = null;
				if (pending.size) run();
			});
	}

	return {
		/**
		 * Syncs shortly after a change in `orgId`'s books (several changes in a
		 * row sync once). Without an organization id, syncs all of them.
		 */
		schedule(orgId) {
			pending.add(typeof orgId === "number" ? orgId : "all");
			clearTimeout(timer);
			timer = setTimeout(run, 500);
			timer.unref?.();
		},
		/** First sync now, then hourly, so invoices become overdue without anyone opening the page. */
		start() {
			pending.add("all");
			run();
			setInterval(() => (pending.add("all"), run()), HOURLY).unref();
		},
	};
}
