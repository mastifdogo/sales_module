// Scheduled sends (0.24.0): email an invoice, quote or estimate at a time a
// person chooses instead of now. One waits per document (scheduled_sends);
// a timer checks every minute, in every organization, and sends what is due
// through the same sendDocument() as the Send button: a draft invoice is
// issued then, a draft quote or estimate becomes "sent", the PDF is filed.
//
// Nothing is sent twice: a due row is claimed ("sending") before it is sent,
// and one left "sending" by a stopped server is marked failed at startup,
// for a person to look at the email history and send again if need be.

import { KINDS } from "./common.mjs";

const EVERY_MINUTE = 60 * 1000;
const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const BATCH = 20;
const CLOSED = ["void", "declined", "converted"];

export function scheduledSends(ctx, h, mail, docs, dashboard) {
	const { T, q, bad, conflict, body, text, id } = h;
	let timer = null;
	let running = null;

	/** The time to send at: an ISO date and time, in the future, at most a year ahead. */
	function sendAt(v) {
		if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) throw bad("send_at must be a date and time with its time zone, e.g. 2026-12-01T09:00:00Z");
		const t = Date.parse(v);
		if (Number.isNaN(t)) throw bad("send_at is not a valid date and time");
		const now = Date.now();
		if (t < now - EVERY_MINUTE) throw bad("send_at must be in the future");
		if (t > now + MAX_AHEAD_MS) throw bad("send_at must be within a year");
		return new Date(Math.max(t, now)).toISOString();
	}

	/** What a waiting send would use, checked now so mistakes show when it's scheduled, not when it fails. */
	function emailFields(o, doc) {
		const field = (k, max, multiline) => (o[k] === undefined || o[k] === null ? null : text(o, k, max, { multiline }));
		const to = field("to", 2000);
		const cc = field("cc", 2000);
		const subject = o.subject === undefined || o.subject === null ? null : text(o, "subject", 300, { required: true });
		const message = field("message", 10000, true);
		const list = mail.addresses(to ?? doc.customer.email, "to", false);
		if (list.length === 0) throw bad(to === null ? "the customer has no email address: add one, or fill in To" : "to: add at least one recipient");
		mail.addresses(cc ?? doc.customer.cc_emails, "cc", false);
		return { to, cc, subject, message };
	}

	for (const [kind, K] of Object.entries(KINDS)) {
		const path = `/${K.plural}/:id/schedule`;

		// Schedule (or move) the email of a document: { send_at, to?, cc?, subject?, message? }.
		ctx.route("PUT", path, async (req) => {
			const did = id(req, "id", kind);
			const o = body(req);
			const doc = await docs.getDocument(did, kind);
			if (CLOSED.includes(doc.status)) throw conflict(`this ${kind} is ${doc.status}`);
			const at = sendAt(o.send_at);
			const f = emailFields(o, doc);
			const waiting = await q(`SELECT status FROM ${T("scheduled_sends")} WHERE document_id = $1 AND status = 'sending'`, [did]);
			if (waiting.rows[0]) throw conflict(`this ${kind} is being emailed right now`);
			// The one waiting (or a failed one) gives way to the new time.
			await q(
				`UPDATE ${T("scheduled_sends")} SET status = 'cancelled', error = CASE WHEN status = 'failed' THEN error ELSE 'rescheduled' END, finished_at = coalesce(finished_at, now())
				  WHERE document_id = $1 AND status IN ('pending', 'failed')`,
				[did],
			);
			try {
				await q(
					`INSERT INTO ${T("scheduled_sends")} (document_id, send_at, to_emails, cc_emails, subject, message, scheduled_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
					[did, at, f.to, f.cc, f.subject, f.message, req.user.username],
				);
			} catch (e) {
				if (e?.code === "23505") throw conflict(`this ${kind} was scheduled or is being emailed at the same moment; try again`);
				throw e;
			}
			ctx.log.info("email scheduled", { document: did, kind, send_at: at, user: req.user.username });
			poke();
			return docs.getDocument(did);
		});

		// Cancel the waiting email (and clear a failed one from the page).
		ctx.route("DELETE", path, async (req) => {
			const did = id(req, "id", kind);
			await docs.getDocument(did, kind); // 404 when missing
			const { rowCount } = await q(
				`UPDATE ${T("scheduled_sends")} SET status = 'cancelled', error = CASE WHEN status = 'failed' THEN error ELSE 'cancelled by ' || $2 END, finished_at = coalesce(finished_at, now())
				  WHERE document_id = $1 AND status IN ('pending', 'failed')`,
				[did, req.user.username],
			);
			if (rowCount === 0) {
				const sending = await q(`SELECT 1 FROM ${T("scheduled_sends")} WHERE document_id = $1 AND status = 'sending'`, [did]);
				if (sending.rows[0]) throw conflict(`this ${kind} is being emailed right now`);
			}
			return docs.getDocument(did);
		});
	}

	// Every email waiting to go out, soonest first.
	ctx.route("GET", "/scheduled-sends", async () => {
		const { rows } = await q(
			`SELECT s.id, s.document_id, d.kind, d.number, d.status AS document_status, c.name AS customer_name, s.send_at, s.to_emails, s.status, s.error, s.scheduled_by
			   FROM ${T("scheduled_sends")} s JOIN ${T("documents")} d ON d.id = s.document_id JOIN ${h.CUSTOMERS} c ON c.id = d.customer_id
			  WHERE s.status IN ('pending', 'sending') OR (s.status = 'failed' AND (d.sent_at IS NULL OR d.sent_at < s.finished_at))
			  ORDER BY s.status = 'failed' DESC, s.send_at, s.id
			  LIMIT 500`,
		);
		return { data: rows };
	});

	/** Sends what is due in the current organization. Returns how many were tried. */
	async function sendDue() {
		const { rows } = await q(
			`UPDATE ${T("scheduled_sends")} s SET status = 'sending'
			   FROM ${T("documents")} d
			  WHERE d.id = s.document_id
			    AND s.id IN (SELECT id FROM ${T("scheduled_sends")} WHERE status = 'pending' AND send_at <= now() ORDER BY send_at, id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
			RETURNING s.id, s.document_id, d.kind, s.to_emails, s.cc_emails, s.subject, s.message, s.scheduled_by`,
		);
		for (const r of rows) {
			try {
				await docs.sendDocument(String(r.document_id), r.kind, { to: r.to_emails, cc: r.cc_emails, subject: r.subject, message: r.message }, { username: r.scheduled_by });
				await q(`UPDATE ${T("scheduled_sends")} SET status = 'sent', error = '', finished_at = now() WHERE id = $1`, [r.id]);
				ctx.log.info("scheduled email sent", { document: String(r.document_id), scheduled: String(r.id) });
			} catch (e) {
				const msg = String(e?.message || e).slice(0, 1000);
				await q(`UPDATE ${T("scheduled_sends")} SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [r.id, msg]).catch(() => {});
				ctx.log.warn("scheduled email failed", { document: String(r.document_id), scheduled: String(r.id), err: msg });
			}
		}
		return rows.length;
	}

	async function runAll() {
		await ctx.orgs.forEach(async (org) => {
			try {
				if ((await sendDue()) > 0) dashboard.schedule(org?.id);
			} catch (e) {
				ctx.log.warn("scheduled sends failed", { err: e.message, ...(org ? { organization: org.id } : {}) });
			}
		});
	}

	/** One run at a time. */
	function run() {
		if (running) return;
		running = runAll()
			.catch((e) => ctx.log.warn("scheduled sends failed", { err: e.message }))
			.finally(() => (running = null));
	}

	/** Looks soon, for a send scheduled for (about) now. */
	function poke() {
		clearTimeout(timer);
		timer = setTimeout(run, 2000);
		timer.unref?.();
	}

	return {
		/** At startup, in each organization: a send cut short by a stop isn't sent again blindly. */
		async recover(org) {
			try {
				const { rowCount } = await q(
					`UPDATE ${T("scheduled_sends")} SET status = 'failed', error = 'the server stopped while this was being sent: check the email history before sending again', finished_at = now()
					  WHERE status = 'sending'`,
				);
				if (rowCount) ctx.log.warn("scheduled sends interrupted", { count: rowCount, ...(org ? { organization: org.id } : {}) });
			} catch (e) {
				ctx.log.warn("could not check scheduled sends", { err: e.message });
			}
		},
		/** Checks every minute from now on. */
		start() {
			poke();
			setInterval(run, EVERY_MINUTE).unref?.();
		},
		sendDue,
	};
}
