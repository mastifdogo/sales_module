// What customers owe: each customer's unpaid and part-paid invoices with the
// amount owing, due date and days overdue, and a total; and, for an invoice
// due within a week or overdue, a friendly reminder drafted for a person to
// edit and send themselves (Sales never sends it).

import { today } from "../lib/money.mjs";
import { daysOverdue, reminderDraft, reminderDue } from "../lib/reminder.mjs";

export function owingRoutes(ctx, h) {
	const { T, q, notFound, conflict, loadSettings, CUSTOMERS } = h;
	const n = (v) => Number(v);

	ctx.route("GET", "/owing", async () => {
		const t = today();
		// Open means issued and not paid in full: not drafts, not void, not paid (or tagged paid in Ledger).
		const { rows } = await q(
			`SELECT d.id, d.number, d.issue_date::text, d.due_date::text, d.currency, d.total_cents, d.paid_cents,
			        d.total_cents - d.paid_cents AS owing_cents, d.customer_id, c.name AS customer, c.company, c.email
			   FROM ${T("documents")} d JOIN ${CUSTOMERS} c ON c.id = d.customer_id
			  WHERE d.kind = 'invoice' AND d.status = 'open' AND NOT d.paid_by_tag AND d.total_cents > d.paid_cents
			  ORDER BY lower(c.name), d.customer_id, d.due_date, d.id
			  LIMIT 2000`,
		);
		const customers = new Map();
		const grand = new Map();
		for (const r of rows) {
			const key = String(r.customer_id);
			if (!customers.has(key)) customers.set(key, { id: n(r.customer_id), name: r.customer, company: r.company, email: r.email, totals: new Map(), invoices: [], days_overdue: 0 });
			const c = customers.get(key);
			const owing = BigInt(r.owing_cents);
			const late = daysOverdue(r.due_date, t);
			c.invoices.push({
				id: n(r.id),
				number: r.number,
				issue_date: r.issue_date,
				due_date: r.due_date,
				currency: r.currency,
				total_cents: n(r.total_cents),
				paid_cents: n(r.paid_cents),
				owing_cents: n(owing),
				part_paid: BigInt(r.paid_cents) > 0n,
				days_overdue: late,
				reminder: reminderDue(r.due_date, t),
			});
			c.days_overdue = Math.max(c.days_overdue, late);
			c.totals.set(r.currency, (c.totals.get(r.currency) ?? 0n) + owing);
			grand.set(r.currency, (grand.get(r.currency) ?? 0n) + owing);
		}
		const totals = (m) => [...m].map(([currency, cents]) => ({ currency, cents: n(cents) }));
		return {
			today: t,
			totals: totals(grand),
			customers: [...customers.values()].map((c) => ({ ...c, totals: totals(c.totals) })),
		};
	});

	// A reminder to edit and send yourself; nothing is sent.
	ctx.route("GET", "/owing/:id/reminder", async (req) => {
		const did = h.id(req, "id", "invoice");
		const { rows } = await q(
			`SELECT d.number, d.issue_date::text, d.due_date::text, d.currency, d.total_cents, d.paid_cents, d.status, d.paid_by_tag,
			        c.name, c.company, c.email, c.cc_emails
			   FROM ${T("documents")} d JOIN ${CUSTOMERS} c ON c.id = d.customer_id WHERE d.id = $1 AND d.kind = 'invoice'`,
			[did],
		);
		const r = rows[0];
		if (!r) throw notFound("invoice");
		if (r.status !== "open" || r.paid_by_tag || BigInt(r.total_cents) <= BigInt(r.paid_cents)) throw conflict(`${r.number} isn't owing anything`);
		const t = today();
		if (!reminderDue(r.due_date, t)) throw conflict(`${r.number} isn't due for more than a week; reminders are for invoices due within 7 days or overdue`);
		const s = await loadSettings();
		return reminderDraft({
			invoice: r,
			customer: { name: r.name, company: r.company, email: r.email, cc_emails: r.cc_emails },
			business: { name: s.business_name, email: s.business_email },
			today: t,
		});
	});
}
