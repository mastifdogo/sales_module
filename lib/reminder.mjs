// A friendly payment reminder for an invoice due soon or overdue, drafted for
// a person to edit and send themselves. Sales never sends it.

import { addDays, formatMoney } from "./money.mjs";

/** Reminders are offered from this many days before the due date. */
export const REMIND_DAYS_BEFORE = 7;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "2026-12-18" → "December 18, 2026". */
export function longDate(d) {
	const [y, m, day] = String(d).split("-").map(Number);
	return `${MONTHS[m - 1]} ${day}, ${y}`;
}

/** Whole days from `a` to `b` (YYYY-MM-DD), negative when b is earlier. */
export function daysBetween(a, b) {
	return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

/** Days past due (0 when not yet due). */
export const daysOverdue = (due, today) => Math.max(0, daysBetween(due, today));

/** Whether an invoice is due within REMIND_DAYS_BEFORE days, or overdue. */
export const reminderDue = (due, today) => due <= addDays(today, REMIND_DAYS_BEFORE);

const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

/**
 * invoice: { number, issue_date, due_date, currency, total_cents, paid_cents }
 * customer: { name, company, email, cc_emails }
 * business: { name, email }  (what the settings say)
 * → { to, cc, subject, body, days_overdue, due_in_days }
 */
export function reminderDraft({ invoice, customer, business = {}, today }) {
	const owing = BigInt(invoice.total_cents) - BigInt(invoice.paid_cents);
	const paid = BigInt(invoice.paid_cents);
	const dueIn = daysBetween(today, invoice.due_date);
	const amount = formatMoney(owing, invoice.currency);
	const due = longDate(invoice.due_date);
	// The whole name: it may be a business ("Hi Acme Renovations"); edit it to a first name if you like.
	const greetingName = (customer.name || customer.company || "").trim() || "there";
	const from = (business.name || "").trim();

	let subject;
	let when;
	if (dueIn > 1) {
		subject = `Friendly reminder: invoice ${invoice.number} is due ${due}`;
		when = `is due on ${due}, in ${plural(dueIn, "day")}`;
	} else if (dueIn === 1) {
		subject = `Friendly reminder: invoice ${invoice.number} is due tomorrow`;
		when = `is due tomorrow, ${due}`;
	} else if (dueIn === 0) {
		subject = `Friendly reminder: invoice ${invoice.number} is due today`;
		when = `is due today`;
	} else {
		subject = `Reminder: invoice ${invoice.number} was due ${due}`;
		when = `was due on ${due}, ${plural(-dueIn, "day")} ago`;
	}
	const balance = paid > 0n ? `the remaining ${amount} on invoice ${invoice.number} (thank you for the ${formatMoney(paid, invoice.currency)} already paid)` : `invoice ${invoice.number} for ${amount}`;
	const howToPay = business.email ? `You can pay by Interac e-Transfer to ${business.email}, or as shown on the invoice.` : "Payment details are on the invoice.";
	const body = [
		`Hi ${greetingName},`,
		"",
		`I hope you're well. This is a friendly reminder that ${balance} ${when}.`,
		"",
		`${howToPay} If you've already sent it, thank you, and please ignore this note.`,
		"",
		"Let me know if you have any questions.",
		"",
		"Thanks,",
		from,
	]
		.join("\n")
		.trimEnd();
	return {
		to: customer.email || "",
		cc: customer.cc_emails || "",
		subject,
		body,
		days_overdue: Math.max(0, -dueIn),
		due_in_days: dueIn,
	};
}
