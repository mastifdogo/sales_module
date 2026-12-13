// Interac e-Transfers from Ledger's Gmail connection (ctx.gmail): finds the
// "You've received $X from NAME and it has been automatically deposited"
// notifications, keeps only genuine ones (from payments.interac.ca, passing
// SPF, DKIM and DMARC as Gmail checked them on arrival), and saves each as an
// unapplied customer payment. A person then confirms who it is from (Sales
// remembers that name for next time) and which invoices it pays, on the
// Payments tab; nothing is applied before that. Runs on a schedule and from
// the "Check for payments" button.

import { addDays, formatDecimal, formatMoney, today } from "../lib/money.mjs";
import { INTERAC_DOMAIN, checkInterac, guessCustomer, parseNotification, senderKey, suggestAllocations } from "../lib/interac.mjs";

/** The first check looks this far back; later ones only at mail newer than the last check. */
export const FIRST_DAYS = 30;
/** Each check looks a little before the last one, for mail Gmail indexed late; duplicates are skipped. */
const OVERLAP_MS = 60 * 60 * 1000;
const MAX_MESSAGES = 500;
const TICK_MS = 10 * 60 * 1000;
export const METHOD = "Interac e-Transfer";

/** A local calendar date (YYYY-MM-DD) for a time. */
function localDate(d) {
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * One look through the mailbox. `gmail` is ctx.gmail (search, raw, message);
 * `store` keeps what was seen (SQL in Sales, memory in the tests):
 *   state() → { last_checked_at: Date | null }
 *   seen(ids) → Set of ids already looked at
 *   skip({ id, received_at, outcome: "skipped" | "outgoing", reason, subject, from })
 *   add({ id, received_at, payment_date, amount_cents, currency, sender_name, sender_key, reference, message, subject, from }) → true if new
 *   finish({ last_checked_at, searched_from, found, imported, skipped, error })
 * Returns the counts. A message that couldn't be read (Gmail hiccup) is not
 * recorded, and the next check starts early enough to read it again.
 */
export async function checkMail({ gmail, store, now = new Date(), log = null }) {
	const state = await store.state();
	const last = state.last_checked_at ? new Date(state.last_checked_at) : null;
	const from = last ? new Date(last.getTime() - OVERLAP_MS) : new Date(now.getTime() - FIRST_DAYS * 86400000);
	const query = `from:${INTERAC_DOMAIN} after:${Math.floor(from.getTime() / 1000)}`;
	const counts = { searched_from: from.toISOString(), found: 0, imported: 0, skipped: 0, outgoing: 0, failed: 0 };
	let messages = [];
	try {
		let pageToken;
		do {
			const r = await gmail.search(query, { max: 100, ...(pageToken ? { pageToken } : {}) });
			messages.push(...(r.messages ?? []));
			pageToken = r.nextPageToken ?? null;
		} while (pageToken && messages.length < MAX_MESSAGES);
	} catch (e) {
		await store.finish({ last_checked_at: last, searched_from: from, found: 0, imported: 0, skipped: 0, error: e.message });
		throw e;
	}
	// A message can be listed twice across pages: once is enough.
	messages = [...new Map(messages.map((m) => [m.id, m])).values()];
	counts.found = messages.length;
	const seen = await store.seen(messages.map((m) => m.id));
	let retryFrom = null;
	for (const m of messages) {
		if (seen.has(m.id)) continue;
		const received = m.date ? new Date(m.date) : now;
		const base = { id: m.id, received_at: received, subject: String(m.subject ?? "").slice(0, 500), from: String(m.from ?? "").slice(0, 300) };
		try {
			const auth = checkInterac(await gmail.raw(m.id));
			if (!auth.ok) {
				await store.skip({ ...base, outcome: "skipped", reason: `Failed the authenticity check: ${auth.reason}.` });
				counts.skipped++;
				continue;
			}
			const detail = await gmail.message(m.id);
			const n = parseNotification({ subject: detail.subject ?? m.subject, text: detail.text, html: detail.html });
			if (n.kind === "outgoing") {
				await store.skip({ ...base, outcome: "outgoing", reason: "A transfer you sent." });
				counts.outgoing++;
				continue;
			}
			if (n.kind !== "received") {
				await store.skip({ ...base, outcome: "skipped", reason: `Not an incoming payment: ${n.reason}.` });
				counts.skipped++;
				continue;
			}
			if (!n.deposited) {
				await store.skip({ ...base, outcome: "skipped", reason: `Not deposited automatically: ${formatMoney(n.amount_cents, n.currency)} from ${n.sender} waits to be accepted at your bank. Record it on the invoice once it is in.` });
				counts.skipped++;
				continue;
			}
			if (!["CAD", "USD"].includes(n.currency)) {
				await store.skip({ ...base, outcome: "skipped", reason: `In ${n.currency}, which Sales doesn't use.` });
				counts.skipped++;
				continue;
			}
			const added = await store.add({
				...base,
				payment_date: localDate(received),
				amount_cents: n.amount_cents,
				currency: n.currency,
				sender_name: n.sender,
				sender_key: senderKey(n.sender) || n.sender.toLowerCase(),
				reference: n.reference,
				message: n.message,
			});
			if (added) counts.imported++;
		} catch (e) {
			counts.failed++;
			if (!retryFrom || received < retryFrom) retryFrom = received;
			log?.warn("could not read an e-Transfer notification; it is tried again at the next check", { message: m.id, err: e.message });
		}
	}
	// Mail newer than this check is looked at next time; one that failed is searched again.
	const next = retryFrom ? new Date(Math.max(from.getTime(), retryFrom.getTime() - 1000)) : now;
	await store.finish({
		last_checked_at: next,
		searched_from: from,
		found: counts.found,
		imported: counts.imported,
		skipped: counts.skipped,
		error: counts.failed ? `${counts.failed} message${counts.failed === 1 ? "" : "s"} couldn't be read; tried again next time.` : "",
	});
	return counts;
}

export function etransferRoutes(ctx, h, docs, pay, dashboard) {
	const { T, q, bad, notFound, conflict, body, isId, loadSettings, CUSTOMERS } = h;

	// ---- the store, in Sales' tables ---------------------------------------------------------

	const store = {
		async state() {
			const { rows } = await q(`SELECT last_checked_at FROM ${T("etransfer_checks")} WHERE id = 1`);
			return { last_checked_at: rows[0]?.last_checked_at ?? null };
		},
		async seen(ids) {
			if (!ids.length) return new Set();
			const { rows } = await q(`SELECT gmail_message_id FROM ${T("etransfer_mail")} WHERE gmail_message_id = ANY($1::text[])`, [ids]);
			return new Set(rows.map((r) => r.gmail_message_id));
		},
		async skip(m) {
			await q(
				`INSERT INTO ${T("etransfer_mail")} (gmail_message_id, received_at, outcome, reason, subject, from_address) VALUES ($1, $2, $3, $4, $5, $6)
				 ON CONFLICT (gmail_message_id) DO NOTHING`,
				[m.id, m.received_at, m.outcome, m.reason.slice(0, 1000), m.subject, m.from],
			);
		},
		async add(t) {
			// The message and the transfer go in together, once: a message already there adds nothing.
			const { rows } = await q(
				`WITH mail AS (
					INSERT INTO ${T("etransfer_mail")} (gmail_message_id, received_at, outcome, subject, from_address) VALUES ($1, $2, 'imported', $10, $11)
					ON CONFLICT (gmail_message_id) DO NOTHING RETURNING gmail_message_id
				)
				INSERT INTO ${T("etransfers")} (gmail_message_id, received_at, payment_date, amount_cents, currency, sender_name, sender_key, reference, message)
				SELECT gmail_message_id, $2, $3::date, $4::bigint, $5, $6, $7, $8, $9 FROM mail RETURNING id`,
				[t.id, t.received_at, t.payment_date, t.amount_cents.toString(), t.currency, t.sender_name, t.sender_key.slice(0, 200), t.reference, t.message, t.subject, t.from],
			);
			return rows.length > 0;
		},
		async finish(r) {
			await q(
				`UPDATE ${T("etransfer_checks")} SET last_checked_at = $1, searched_from = $2, found = $3, imported = $4, skipped = $5, error = $6 WHERE id = 1`,
				[r.last_checked_at, r.searched_from, r.found, r.imported, r.skipped, String(r.error ?? "").slice(0, 1000)],
			);
		},
	};

	async function gmailProblem() {
		if (!ctx.gmail) return "This Ledger has no Gmail connection for modules; update Ledger.";
		try {
			const st = await ctx.gmail.status();
			if (!st.connected) return "Gmail isn't connected. An admin can connect it under Settings → Mail → Gmail.";
			if (!st.canRead) return "Sales isn't allowed to read mail yet. An admin can allow it under Settings → Mail → Gmail.";
			return "";
		} catch (e) {
			return e.message;
		}
	}

	/** Runs one check unless one is running already (the schedule and the button share it). */
	async function runCheck() {
		const problem = await gmailProblem();
		if (problem) throw conflict(problem);
		const lock = await q(
			`UPDATE ${T("etransfer_checks")} SET running_since = now() WHERE id = 1 AND (running_since IS NULL OR running_since < now() - interval '15 minutes') RETURNING id`,
		);
		if (!lock.rowCount) throw conflict("A check for payments is running already; try again in a minute.");
		try {
			return await checkMail({ gmail: ctx.gmail, store, log: ctx.log });
		} finally {
			await q(`UPDATE ${T("etransfer_checks")} SET running_since = NULL WHERE id = 1`);
		}
	}

	const checkHours = (v) => (typeof v.etransfer_check_hours === "number" && v.etransfer_check_hours >= 0 ? v.etransfer_check_hours : 1);

	// ---- listing, with who it's from and what it probably pays -------------------------------

	const APPLIED = `coalesce((SELECT sum(p.amount_cents) FROM ${T("payments")} p WHERE p.id = ANY(e.payment_ids)), 0)::bigint`;
	const SHOW = {
		to_match: `x.status IN ('open', 'applying') AND x.applied_cents < x.amount_cents ORDER BY x.payment_date, x.id LIMIT 300`,
		done: `x.status = 'open' AND x.applied_cents >= x.amount_cents ORDER BY x.payment_date DESC, x.id DESC LIMIT 100`,
		dismissed: `x.status = 'dismissed' ORDER BY x.payment_date DESC, x.id DESC LIMIT 100`,
	};

	async function loadTransfers(where, params = []) {
		const { rows } = await q(
			`SELECT * FROM (
				SELECT e.id, e.received_at, e.payment_date, e.payment_date::text AS date, e.amount_cents, e.currency, e.sender_name, e.sender_key,
				       e.reference, e.message, e.customer_id, e.status, e.payment_ids, e.decided_by, e.decided_at,
				       ${APPLIED} AS applied_cents, s.customer_id AS linked_customer_id
				  FROM ${T("etransfers")} e LEFT JOIN ${T("etransfer_senders")} s ON s.sender_key = e.sender_key
			) x WHERE ${where}`,
			params,
		);
		return rows;
	}

	async function customerList() {
		const { rows } = await q(`SELECT id, name, company, email, archived FROM ${CUSTOMERS} c ORDER BY archived, lower(name), id LIMIT 5000`);
		return rows;
	}

	/** Open invoices of one customer in one currency, oldest due first, as the suggestion wants them. */
	async function invoicesOf(cid, currency) {
		return (await pay.openInvoices(cid)).filter((i) => i.currency === currency);
	}

	const n = (v) => (v === null || v === undefined ? v : Number(v));

	/** Adds customer, customer_source and suggestion to each transfer still to match. */
	async function describe(rows, { suggest = true } = {}) {
		const customers = await customerList();
		const byId = new Map(customers.map((c) => [String(c.id), c]));
		const active = customers.filter((c) => !c.archived);
		const out = rows.map((r) => {
			let cid = null;
			let source = null;
			if (r.customer_id !== null && byId.has(String(r.customer_id))) [cid, source] = [String(r.customer_id), "confirmed"];
			else if (r.linked_customer_id !== null && byId.has(String(r.linked_customer_id))) [cid, source] = [String(r.linked_customer_id), "remembered"];
			else {
				const g = guessCustomer(r.sender_name, active);
				if (g) [cid, source] = [String(g.id), "suggested"];
			}
			const c = cid ? byId.get(cid) : null;
			return {
				id: n(r.id),
				date: r.date,
				received_at: r.received_at,
				amount_cents: n(r.amount_cents),
				applied_cents: n(r.applied_cents),
				remaining_cents: n(BigInt(r.amount_cents) - BigInt(r.applied_cents)),
				currency: r.currency,
				sender_name: r.sender_name,
				reference: r.reference,
				message: r.message,
				status: r.status,
				payment_count: r.payment_ids?.length ?? 0,
				decided_by: r.decided_by,
				decided_at: r.decided_at,
				customer: c ? { id: n(c.id), name: c.name, company: c.company } : null,
				customer_source: source,
				suggestion: null,
			};
		});
		if (!suggest) return out;
		// Each customer's transfers together, oldest first, so a split payment lands on one invoice.
		const groups = new Map();
		for (const t of out) {
			if (!t.customer || t.status !== "open" || t.remaining_cents <= 0) continue;
			const k = `${t.customer.id}|${t.currency}`;
			if (!groups.has(k)) groups.set(k, []);
			groups.get(k).push(t);
		}
		for (const list of groups.values()) {
			const invoices = await invoicesOf(String(list[0].customer.id), list[0].currency);
			const sug = suggestAllocations(list.map((t) => ({ id: t.id, remaining_cents: t.remaining_cents })), invoices);
			for (const t of list) t.suggestion = plain(sug.get(String(t.id)));
		}
		return out;
	}

	const plain = (s) =>
		s && {
			rule: s.rule,
			reason: s.reason,
			left_cents: n(s.left_cents),
			allocations: s.allocations.map((a) => ({ invoice_id: n(a.invoice_id), number: a.number, amount_cents: n(a.amount_cents) })),
		};

	async function one(eid) {
		const rows = await loadTransfers(`x.id = $1`, [eid]);
		if (!rows[0]) throw notFound("e-Transfer");
		return rows[0];
	}

	async function customerOf(v) {
		if (!isId(v)) throw bad("customer_id is required");
		const { rows } = await q(`SELECT id, name FROM ${CUSTOMERS} c WHERE id = $1`, [String(v)]);
		if (!rows[0]) throw bad("there is no such customer");
		return rows[0];
	}

	async function remember(t, cid, user) {
		await q(
			`INSERT INTO ${T("etransfer_senders")} (sender_key, sender_name, customer_id, confirmed_by) VALUES ($1, $2, $3, $4)
			 ON CONFLICT (sender_key) DO UPDATE SET sender_name = EXCLUDED.sender_name, customer_id = EXCLUDED.customer_id,
			        confirmed_by = EXCLUDED.confirmed_by, confirmed_at = now()`,
			[t.sender_key, t.sender_name, String(cid), user.username],
		);
	}

	/**
	 * The bank deposit this transfer already is in the books, if any (imported
	 * from a statement): the one a part of it was applied with before, or the
	 * only unused deposit of the same amount within four days, preferring one
	 * whose description says e-Transfer or names the sender. Applying through it
	 * posts no second deposit.
	 */
	async function depositFor(t, s) {
		if (!s.post_to_ledger || !s.accounts?.[t.currency]?.bank) return null;
		if (t.payment_ids?.length) {
			const { rows } = await q(
				`SELECT matched_entry_id, matched_line_id FROM ${T("payments")} WHERE id = ANY($1::bigint[]) AND matched_line_id IS NOT NULL LIMIT 1`,
				[t.payment_ids.map(String)],
			);
			if (rows[0]) return { entry_id: rows[0].matched_entry_id, line_id: rows[0].matched_line_id };
			// Earlier parts were posted as payments of their own: so is this one.
			const posted = await q(`SELECT 1 FROM ${T("payments")} WHERE id = ANY($1::bigint[]) LIMIT 1`, [t.payment_ids.map(String)]);
			if (posted.rowCount) return null;
		}
		const amount = BigInt(t.amount_cents);
		const from = addDays(t.date, -4);
		const to = addDays(t.date, 4);
		const deps = (await pay.deposits(s, Math.max(10, Math.round((Date.parse(today()) - Date.parse(from)) / 86400000) + 1))).filter(
			(d) => d.currency === t.currency && d.deposit_cents === amount && d.remaining_cents === amount && d.date >= from && d.date <= to,
		);
		if (deps.length <= 1) return deps[0] ?? null;
		const words = senderKey(t.sender_name).split(" ").filter((w) => w.length > 2);
		const named = deps.filter((d) => {
			const txt = senderKey(`${d.description} ${d.reference}`);
			return /\b(?:e ?transfer|interac|etfr|etrf)\b/.test(txt) || words.some((w) => txt.includes(w));
		});
		return named.length === 1 ? named[0] : null;
	}

	// ---- routes ------------------------------------------------------------------------------

	ctx.route("GET", "/etransfers/status", async () => {
		const [problem, st, v, counts] = await Promise.all([
			gmailProblem(),
			q(`SELECT last_checked_at, searched_from, found, imported, skipped, error, running_since IS NOT NULL AS running FROM ${T("etransfer_checks")} WHERE id = 1`),
			ctx.settings.get(),
			q(
				`SELECT count(*) FILTER (WHERE x.status IN ('open', 'applying') AND x.applied_cents < x.amount_cents)::int AS to_match
				   FROM (SELECT e.status, e.amount_cents, ${APPLIED} AS applied_cents FROM ${T("etransfers")} e) x`,
			),
		]);
		const hours = checkHours(v);
		const last = st.rows[0] ?? {};
		return {
			gmail_problem: problem,
			check_hours: hours,
			// The schedule starts after the first check in these books, so organizations sharing
			// the one Gmail account don't each import the same transfers.
			scheduled: hours > 0 && Boolean(last.last_checked_at),
			last_checked_at: last.last_checked_at ?? null,
			last: last.last_checked_at ? { found: last.found, imported: last.imported, skipped: last.skipped, error: last.error } : null,
			running: Boolean(last.running),
			to_match: counts.rows[0]?.to_match ?? 0,
		};
	});

	// The "Check for payments" button.
	ctx.route("POST", "/etransfers/check", async () => {
		const r = await runCheck();
		return { ...r, data: await describe(await loadTransfers(SHOW.to_match)) };
	});

	ctx.route("GET", "/etransfers", async (req) => {
		const show = req.query.get("show") || "to_match";
		if (!SHOW[show]) throw bad(`show must be ${Object.keys(SHOW).join(", ")}`);
		return { data: await describe(await loadTransfers(SHOW[show]), { suggest: show === "to_match" }) };
	});

	// Emails from payments.interac.ca that weren't imported, and why.
	ctx.route("GET", "/etransfers/skipped", async () => {
		const { rows } = await q(
			`SELECT gmail_message_id AS id, received_at, outcome, reason, subject, from_address, checked_at
			   FROM ${T("etransfer_mail")} WHERE outcome <> 'imported' ORDER BY coalesce(received_at, checked_at) DESC LIMIT 100`,
		);
		return { data: rows };
	});

	// What the transfer would pay if it were from this customer (the Change dialog).
	ctx.route("GET", "/etransfers/:id/suggest", async (req) => {
		const eid = h.id(req, "id", "e-Transfer");
		const t = await one(eid);
		const c = await customerOf(req.query.get("customer_id"));
		const invoices = await invoicesOf(String(c.id), t.currency);
		const remaining = BigInt(t.amount_cents) - BigInt(t.applied_cents);
		const sug = suggestAllocations([{ id: t.id, remaining_cents: remaining }], invoices).get(String(t.id));
		return {
			customer: { id: n(c.id), name: c.name },
			invoices: invoices.map((i) => ({ id: n(i.id), number: i.number, issue_date: i.issue_date, due_date: i.due_date, balance_cents: n(i.balance_cents) })),
			suggestion: plain(sug),
		};
	});

	// One tap: this transfer is from this customer and pays these invoices.
	// Without allocations, what Sales suggests; [] only links the customer.
	ctx.route("POST", "/etransfers/:id/confirm", async (req) => {
		const eid = h.id(req, "id", "e-Transfer");
		const o = body(req);
		const c = await customerOf(o.customer_id);
		const claimed = await q(`UPDATE ${T("etransfers")} SET status = 'applying' WHERE id = $1 AND status = 'open' RETURNING id`, [eid]);
		if (!claimed.rowCount) {
			const { rowCount } = await q(`SELECT 1 FROM ${T("etransfers")} WHERE id = $1`, [eid]);
			throw rowCount ? conflict("this e-Transfer is being applied or was dismissed; reload") : notFound("e-Transfer");
		}
		try {
			const t = await one(eid);
			const remaining = BigInt(t.amount_cents) - BigInt(t.applied_cents);
			const invoices = await invoicesOf(String(c.id), t.currency);
			let raw = o.allocations;
			if (raw === undefined) {
				const sug = suggestAllocations([{ id: t.id, remaining_cents: remaining }], invoices).get(String(t.id));
				raw = sug.allocations.map((a) => ({ invoice_id: a.invoice_id, amount: formatDecimal(a.amount_cents, 2, 2) }));
			}
			if (!Array.isArray(raw)) throw bad("allocations must be a list");
			const recorded = [];
			if (raw.length) {
				if (remaining <= 0n) throw conflict("this e-Transfer is applied in full already");
				const allocs = pay.allocations(raw, invoices);
				const sum = allocs.reduce((s, a) => s + a.cents, 0n);
				if (sum > remaining) throw bad(`that's more than the ${formatMoney(remaining, t.currency)} of this e-Transfer not yet applied`);
				const s = await loadSettings();
				const deposit = await depositFor(t, s);
				const reference = (t.reference || t.sender_name).slice(0, 100);
				const keep = async (pid) => {
					recorded.push(pid);
					await q(`UPDATE ${T("etransfers")} SET payment_ids = array_append(payment_ids, $2::bigint) WHERE id = $1`, [eid, String(pid)]);
				};
				if (deposit) {
					await pay.applyDeposit(deposit.entry_id, deposit.line_id, allocs.map((a) => ({ invoice_id: a.invoice.id, amount: formatDecimal(a.cents, 2, 2) })), METHOD, req.user, keep);
				} else {
					await pay.recordAll(allocs, { date: t.date, method: METHOD, reference }, req.user, keep);
				}
			}
			await q(`UPDATE ${T("etransfers")} SET status = 'open', customer_id = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [eid, String(c.id), req.user.username]);
			await remember(t, c.id, req.user);
			ctx.log.info("e-Transfer confirmed", { etransfer: eid, customer: String(c.id), payments: recorded.length, user: req.user.username });
			const after = (await describe([await one(eid)], { suggest: false }))[0];
			return ctx.response(201, { ...after, recorded: recorded.length });
		} catch (e) {
			await q(`UPDATE ${T("etransfers")} SET status = 'open' WHERE id = $1 AND status = 'applying'`, [eid]);
			throw e;
		}
	});

	// Not a customer payment (a refund, a friend paying you back): out of the list.
	ctx.route("POST", "/etransfers/:id/dismiss", async (req) => {
		const eid = h.id(req, "id", "e-Transfer");
		const { rowCount } = await q(
			`UPDATE ${T("etransfers")} SET status = 'dismissed', decided_by = $2, decided_at = now() WHERE id = $1 AND status = 'open'`,
			[eid, req.user.username],
		);
		if (!rowCount) throw conflict("this e-Transfer is being applied, was dismissed already, or doesn't exist");
	});

	ctx.route("POST", "/etransfers/:id/restore", async (req) => {
		const eid = h.id(req, "id", "e-Transfer");
		const { rowCount } = await q(`UPDATE ${T("etransfers")} SET status = 'open', decided_by = $2, decided_at = now() WHERE id = $1 AND status = 'dismissed'`, [eid, req.user.username]);
		if (!rowCount) throw conflict("this e-Transfer isn't dismissed");
	});

	// ---- schedule ----------------------------------------------------------------------------

	return {
		/** A check that stopped mid-apply (Ledger restarted) is open again; what it recorded stays in payment_ids. */
		async recover() {
			await q(`UPDATE ${T("etransfers")} SET status = 'open' WHERE status = 'applying'`);
			await q(`UPDATE ${T("etransfer_checks")} SET running_since = NULL WHERE running_since IS NOT NULL`);
		},
		/** Checks every few minutes whether an organization is due a check (Settings → Sales → e-Transfers). */
		start() {
			const tick = () =>
				ctx.orgs
					.forEach(async (org) => {
						const v = await ctx.settings.get();
						const hours = checkHours(v);
						if (hours <= 0) return;
						const { last_checked_at } = await store.state();
						if (!last_checked_at) return; // not until someone checks in these books once
						if (Date.now() - new Date(last_checked_at).getTime() < hours * 3600000 - 60000) return;
						if (await gmailProblem()) return;
						try {
							const r = await runCheck();
							if (r.imported) {
								ctx.log.info("e-Transfers imported", { imported: r.imported, organization: org?.name });
								dashboard.schedule(org?.id);
							}
						} catch (e) {
							if (e.status !== 409) ctx.log.warn("scheduled check for e-Transfers failed", { err: e.message, organization: org?.name });
						}
					})
					.catch((e) => ctx.log.warn("scheduled check for e-Transfers failed", { err: e.message }));
			const timer = setInterval(tick, TICK_MS);
			timer.unref?.();
		},
	};
}
