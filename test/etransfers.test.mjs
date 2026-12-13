import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInterac, guessCustomer, parseNotification, senderKey, suggestAllocations } from "../lib/interac.mjs";
import { daysOverdue, reminderDraft, reminderDue } from "../lib/reminder.mjs";
import { checkMail } from "../server/etransfers.mjs";

// ---- messages as Gmail stores them --------------------------------------------------------------

const GOOD_AR =
	"mx.google.com;\r\n       dkim=pass header.i=@payments.interac.ca header.s=s1 header.b=abc;\r\n       spf=pass (google.com: domain of notify@payments.interac.ca designates 1.2.3.4 as permitted sender) smtp.mailfrom=notify@payments.interac.ca;\r\n       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=payments.interac.ca";

function raw({ from = "Interac e-Transfer <notify@payments.interac.ca>", ar = [GOOD_AR], subject = "x", body = "" } = {}) {
	const lines = [...ar.map((a) => `Authentication-Results: ${a}`), "Received: from mail.example by mx.google.com", `From: ${from}`, `Subject: ${subject}`, "MIME-Version: 1.0", "", body];
	return Buffer.from(lines.join("\r\n"), "latin1");
}

const received = (amount, name, { message = "", ref = "CA1AbCdEf9", auto = true } = {}) => ({
	subject: `INTERAC e-Transfer: You've received $${amount} from ${name}${auto ? " and it has been automatically deposited." : "."}`,
	text: [
		"Hi MARCUS,",
		"",
		`${name} has sent you $${amount} (CAD)${auto ? " and the money has been automatically deposited into your bank account at Royal Bank." : ". To deposit your money, click here."}`,
		"",
		message ? `Message: ${message}` : "",
		`Reference Number: ${ref}`,
	].join("\n"),
});

// ---- authenticity ------------------------------------------------------------------------------

test("a genuine Interac notification passes the authenticity check", () => {
	assert.deepEqual(checkInterac(raw()), { ok: true, from: "notify@payments.interac.ca" });
});

test("messages that fail authentication, or only look like Interac, are refused", () => {
	const fails = (opts, why) => {
		const r = checkInterac(raw(opts));
		assert.equal(r.ok, false, why);
		return r.reason;
	};
	assert.match(fails({ from: "Interac e-Transfer <notify@payments-interac.ca>" }, "look-alike domain"), /not sent from payments\.interac\.ca/);
	assert.match(fails({ from: "notify@payments.interac.ca.evil.example" }, "suffix trick"), /not sent from/);
	assert.match(fails({ from: '"notify@payments.interac.ca" <scam@evil.example>' }, "address in the display name"), /not sent from/);
	assert.match(fails({ ar: [GOOD_AR.replace("dkim=pass", "dkim=fail")] }, "DKIM failed"), /DKIM/);
	assert.match(fails({ ar: [GOOD_AR.replace("header.i=@payments.interac.ca", "header.i=@evil.example")] }, "signed by someone else"), /DKIM.*evil\.example/);
	assert.match(fails({ ar: [GOOD_AR.replace("spf=pass", "spf=softfail")] }, "SPF"), /SPF softfail/);
	assert.match(fails({ ar: [GOOD_AR.replace("dmarc=pass", "dmarc=fail")] }, "DMARC"), /DMARC fail/);
	assert.match(fails({ ar: [] }, "no results"), /no authentication results/);
	assert.match(fails({ ar: [GOOD_AR.replace("mx.google.com", "mx.evil.example")] }, "results from another server"), /weren't added by Gmail/);
	// A forger adds a passing header of their own; Gmail's, on top, says it failed.
	assert.match(fails({ ar: ["mx.google.com; dkim=none; spf=fail smtp.mailfrom=evil.example; dmarc=fail header.from=payments.interac.ca", GOOD_AR] }, "forged header below Gmail's"), /SPF fail/);
	// Two From headers: which one a mail client shows is anyone's guess.
	const two = Buffer.from(`Authentication-Results: ${GOOD_AR}\r\nFrom: notify@payments.interac.ca\r\nFrom: scam@evil.example\r\n\r\n`, "latin1");
	assert.equal(checkInterac(two).ok, false);
});

// ---- what the email says ------------------------------------------------------------------------

test("reads amount, sender, reference and message from an incoming transfer", () => {
	assert.deepEqual(parseNotification(received("1,250.00", "JOHN SMITH", { message: "Invoice INV-0012" })), {
		kind: "received",
		deposited: true,
		amount_cents: 125000n,
		currency: "CAD",
		sender: "JOHN SMITH",
		reference: "CA1AbCdEf9",
		message: "Invoice INV-0012",
	});
	// No message: none is made up. An HTML-only email reads the same.
	const html = parseNotification({
		subject: "INTERAC e-Transfer: ACME HOLDINGS sent you money.",
		html: "<p>Hi Marcus,</p><p>ACME HOLDINGS has sent you &#36;75.00 (CAD) and the money has been automatically deposited.</p><p>Reference Number: CA7777777</p>",
	});
	assert.equal(html.message, "");
	assert.equal(html.amount_cents, 7500n);
	assert.equal(html.sender, "ACME HOLDINGS");
	// French.
	const fr = parseNotification({
		subject: "Virement INTERAC : Vous avez reçu 1 234,56 $ de MARIE TREMBLAY et ce montant a été déposé automatiquement.",
		text: "Bonjour MARCUS,\nMARIE TREMBLAY vous a envoyé 1 234,56 $ (CAD) et l'argent a été déposé automatiquement.\nMessage : facture 12\nNuméro de référence : CA9ABCDEF12",
	});
	assert.deepEqual([fr.amount_cents, fr.sender, fr.message, fr.reference, fr.deposited], [123456n, "MARIE TREMBLAY", "facture 12", "CA9ABCDEF12", true]);
	// Waiting to be accepted at the bank: read, but not deposited.
	assert.equal(parseNotification(received("50.00", "JANE DOE", { auto: false })).deposited, false);
	// Subject and body disagree: refused rather than guessed.
	const odd = received("50.00", "JANE DOE");
	odd.text = odd.text.replace("$50.00", "$500.00");
	assert.equal(parseNotification(odd).kind, "other");
});

test("notifications about transfers you sent are ignored", () => {
	for (const subject of [
		"INTERAC e-Transfer: Your money transfer to JANE DOE was deposited.",
		"INTERAC e-Transfer: JANE DOE accepted your money transfer.",
		"INTERAC e-Transfer: JANE DOE deposited your money transfer",
		"Interac e-Transfer: You sent $40.00 to JANE DOE",
		"Virement INTERAC : Votre virement à JANE DOE a été déposé.",
	]) {
		assert.deepEqual(parseNotification({ subject, text: "Hi MARCUS, JANE DOE has deposited your transfer of $40.00." }), { kind: "outgoing" }, subject);
	}
	assert.equal(parseNotification({ subject: "INTERAC e-Transfer: JANE DOE has requested money from you", text: "" }).kind, "other");
});

// ---- importing from the mailbox ----------------------------------------------------------------

function memoryStore() {
	const s = { last: null, mail: new Map(), transfers: [], finished: [] };
	return {
		s,
		state: async () => ({ last_checked_at: s.last }),
		seen: async (ids) => new Set(ids.filter((id) => s.mail.has(id))),
		skip: async (m) => void (s.mail.has(m.id) || s.mail.set(m.id, m)),
		add: async (t) => {
			if (s.mail.has(t.id)) return false;
			s.mail.set(t.id, { ...t, outcome: "imported" });
			s.transfers.push(t);
			return true;
		},
		finish: async (r) => {
			s.finished.push(r);
			if (r.last_checked_at) s.last = r.last_checked_at;
		},
	};
}

function fakeGmail(messages) {
	const queries = [];
	return {
		queries,
		messages,
		async search(query) {
			queries.push(query);
			return { messages: messages.map(({ id, date, subject }) => ({ id, date, subject, from: "notify@payments.interac.ca" })), nextPageToken: null };
		},
		async raw(id) {
			const m = messages.find((x) => x.id === id);
			if (m.fail) throw new Error("Gmail hiccup");
			return raw({ ar: m.ar ?? [GOOD_AR], from: m.from, subject: m.subject });
		},
		async message(id) {
			const m = messages.find((x) => x.id === id);
			return { id, subject: m.subject, text: m.text, html: "" };
		},
	};
}

test("imports each e-Transfer once: duplicate emails and repeated checks add nothing", async () => {
	const a = { id: "m1", date: "2026-12-10T15:00:00Z", ...received("250.00", "JOHN SMITH", { ref: "CA111111" }) };
	const gmail = fakeGmail([a, { ...a }]); // the same message listed twice
	const store = memoryStore();
	const now = new Date("2026-12-13T12:00:00Z");
	const r1 = await checkMail({ gmail, store, now });
	assert.equal(r1.imported, 1);
	assert.equal(store.s.transfers.length, 1);
	assert.deepEqual(
		{ ...store.s.transfers[0], received_at: undefined },
		{ id: "m1", received_at: undefined, subject: a.subject, from: "notify@payments.interac.ca", payment_date: store.s.transfers[0].payment_date, amount_cents: 25000n, currency: "CAD", sender_name: "JOHN SMITH", sender_key: "john smith", reference: "CA111111", message: "" },
	);
	// The first check looks back 30 days; the next only at mail newer than the last check (less an hour's overlap).
	assert.match(gmail.queries[0], /^from:payments\.interac\.ca after:\d+$/);
	assert.equal(Number(gmail.queries[0].split("after:")[1]), Math.floor((now.getTime() - 30 * 86400000) / 1000));
	const later = new Date("2026-12-13T13:00:00Z");
	const r2 = await checkMail({ gmail, store, now: later });
	assert.equal(r2.imported, 0);
	assert.equal(store.s.transfers.length, 1);
	assert.equal(Number(gmail.queries[1].split("after:")[1]), Math.floor((now.getTime() - 3600000) / 1000));
});

test("outgoing transfers, failed authentication and not-deposited transfers are skipped, with the reason kept", async () => {
	const gmail = fakeGmail([
		{ id: "out", date: "2026-12-11T10:00:00Z", subject: "INTERAC e-Transfer: Your money transfer to JANE DOE was deposited.", text: "JANE DOE has deposited your money transfer of $40.00." },
		{ id: "phish", date: "2026-12-11T11:00:00Z", ar: [GOOD_AR.replace("dmarc=pass", "dmarc=fail")], ...received("999.00", "SCAMMER") },
		{ id: "wait", date: "2026-12-11T12:00:00Z", ...received("80.00", "JANE DOE", { auto: false }) },
		{ id: "ok", date: "2026-12-11T13:00:00Z", ...received("80.00", "JANE DOE") },
	]);
	const store = memoryStore();
	const r = await checkMail({ gmail, store, now: new Date("2026-12-13T12:00:00Z") });
	assert.deepEqual([r.imported, r.skipped, r.outgoing], [1, 2, 1]);
	assert.deepEqual(store.s.transfers.map((t) => t.id), ["ok"]);
	assert.equal(store.s.mail.get("out").outcome, "outgoing");
	assert.match(store.s.mail.get("phish").reason, /^Failed the authenticity check: DMARC fail/);
	assert.match(store.s.mail.get("wait").reason, /^Not deposited automatically/);
});

test("a message Gmail couldn't give is read again at the next check", async () => {
	const msgs = [{ id: "m2", date: "2026-12-12T09:00:00Z", fail: true, ...received("10.00", "AL") }];
	const gmail = fakeGmail(msgs);
	const store = memoryStore();
	const r = await checkMail({ gmail, store, now: new Date("2026-12-13T12:00:00Z") });
	assert.equal(r.imported, 0);
	assert.equal(store.s.mail.size, 0); // not marked as seen
	assert.ok(store.s.last.getTime() < Date.parse("2026-12-12T09:00:00Z")); // the next search reaches it
	msgs[0].fail = false;
	assert.equal((await checkMail({ gmail, store, now: new Date("2026-12-13T13:00:00Z") })).imported, 1);
});

// ---- sender → customer --------------------------------------------------------------------------

test("unknown senders get no customer unless exactly one fits the name", () => {
	const customers = [
		{ id: 1, name: "Acme Renovations", company: "Acme Renovations Ltd" },
		{ id: 2, name: "John Smith", company: "Smith Plumbing" },
		{ id: 3, name: "Mary Jones", company: "" },
		{ id: 4, name: "Mary Jones-Clark", company: "" },
	];
	assert.equal(guessCustomer("JOHN SMITH", customers)?.id, 2);
	assert.equal(guessCustomer("SMITH PLUMBING INC.", customers)?.id, 2);
	assert.equal(guessCustomer("ACME RENOVATIONS LTD", customers)?.id, 1);
	assert.equal(guessCustomer("J SMITH", customers), null); // one word in common isn't enough
	assert.equal(guessCustomer("BOB'S HOLDINGS", customers), null); // unknown sender
	assert.equal(guessCustomer("MARY JONES", customers)?.id, 3); // exact beats near
	assert.equal(guessCustomer("MARY CLARK JONES", customers), null); // fits two customers: a person chooses
	assert.equal(senderKey("  Zoë  O'Brien-Smith "), "zoe o brien smith");
});

// ---- which invoices ------------------------------------------------------------------------------

const inv = (id, cents) => ({ id, number: `INV-${id}`, balance_cents: cents });
const sug = (transfers, invoices) => {
	const m = suggestAllocations(transfers, invoices);
	return Object.fromEntries([...m].map(([k, v]) => [k, { rule: v.rule, left: Number(v.left_cents), pays: v.allocations.map((a) => [a.number, Number(a.amount_cents)]) }]));
};

test("suggests the invoice with the exact amount before the oldest one", () => {
	assert.deepEqual(sug([{ id: 1, remaining_cents: 30000 }], [inv(1, 10000), inv(2, 30000)]), { 1: { rule: "exact", left: 0, pays: [["INV-2", 30000]] } });
});

test("one transfer covering several invoices", () => {
	assert.deepEqual(sug([{ id: 1, remaining_cents: 45000 }], [inv(1, 10000), inv(2, 30000), inv(3, 15000)]), {
		1: { rule: "several", left: 0, pays: [["INV-2", 30000], ["INV-3", 15000]] },
	});
});

test("several transfers adding up to one invoice", () => {
	// 600 + 400 pay INV-2's 1,000 (not the older INV-1, which neither fits).
	assert.deepEqual(sug([{ id: 1, remaining_cents: 60000 }, { id: 2, remaining_cents: 40000 }], [inv(1, 25000), inv(2, 100000)]), {
		1: { rule: "split", left: 0, pays: [["INV-2", 60000]] },
		2: { rule: "exact", left: 0, pays: [["INV-2", 40000]] },
	});
});

test("part payments go to the oldest open invoice, and an overpayment stays unapplied", () => {
	assert.deepEqual(sug([{ id: 1, remaining_cents: 5000 }], [inv(1, 20000), inv(2, 30000)]), { 1: { rule: "oldest", left: 0, pays: [["INV-1", 5000]] } });
	assert.deepEqual(sug([{ id: 1, remaining_cents: 60000 }], [inv(1, 20000), inv(2, 30000)]), {
		1: { rule: "oldest", left: 10000, pays: [["INV-1", 20000], ["INV-2", 30000]] },
	});
	assert.deepEqual(sug([{ id: 1, remaining_cents: 5000 }], []), { 1: { rule: "none", left: 5000, pays: [] } });
});

// ---- reminders ----------------------------------------------------------------------------------

test("reminders are offered within 7 days of the due date or after it, and are friendly", () => {
	assert.equal(reminderDue("2026-12-20", "2026-12-13"), true);
	assert.equal(reminderDue("2026-12-21", "2026-12-13"), false);
	assert.equal(reminderDue("2026-11-01", "2026-12-13"), true);
	assert.equal(daysOverdue("2026-12-03", "2026-12-13"), 10);
	assert.equal(daysOverdue("2026-12-20", "2026-12-13"), 0);
	const customer = { name: "John Smith", email: "john@example.test", cc_emails: "ap@example.test" };
	const soon = reminderDraft({ invoice: { number: "INV-7", due_date: "2026-12-16", currency: "CAD", total_cents: 50000, paid_cents: 0 }, customer, business: { name: "Toews Contracting", email: "pay@example.test" }, today: "2026-12-13" });
	assert.equal(soon.subject, "Friendly reminder: invoice INV-7 is due December 16, 2026");
	assert.equal(soon.to, "john@example.test");
	assert.equal(soon.cc, "ap@example.test");
	assert.match(soon.body, /^Hi John Smith,\n/);
	assert.match(soon.body, /invoice INV-7 for \$500\.00 CAD is due on December 16, 2026, in 3 days\./);
	assert.match(soon.body, /Interac e-Transfer to pay@example\.test/);
	assert.match(soon.body, /Toews Contracting$/);
	const late = reminderDraft({ invoice: { number: "INV-3", due_date: "2026-12-01", currency: "CAD", total_cents: 50000, paid_cents: 20000 }, customer, business: {}, today: "2026-12-13" });
	assert.equal(late.subject, "Reminder: invoice INV-3 was due December 1, 2026");
	assert.equal(late.days_overdue, 12);
	assert.match(late.body, /the remaining \$300\.00 CAD on invoice INV-3 \(thank you for the \$200\.00 CAD already paid\) was due on December 1, 2026, 12 days ago\./);
});
