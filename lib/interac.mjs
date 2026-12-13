// Interac e-Transfer notifications: whether a message really comes from
// Interac (its sender and Gmail's authentication results), what it says
// (amount, sender, reference, message), linking the sender's name to a
// customer, and which open invoices a transfer probably pays. Pure functions,
// no Ledger and no database, so the rules can be tested on their own.

export const INTERAC_DOMAIN = "payments.interac.ca";
/** DKIM signatures from Interac's own domain (payments.interac.ca or a sibling) align with the sender. */
const ORG_DOMAIN = "interac.ca";
/** The only authentication results trusted: the ones Gmail added when the message arrived. */
const GMAIL_AUTHSERV = "mx.google.com";

// ---- headers and authentication --------------------------------------------------------------

/** The header block of an RFC 822 message (Buffer or string) as [{ name (lowercase), value }], in order, unfolded. */
export function parseHeaders(raw) {
	const s = Buffer.isBuffer(raw) ? raw.toString("latin1") : String(raw ?? "");
	const end = s.search(/\r?\n\r?\n/);
	const block = (end === -1 ? s : s.slice(0, end)).replace(/\r?\n[ \t]+/g, " ");
	const out = [];
	for (const line of block.split(/\r?\n/)) {
		const i = line.indexOf(":");
		if (i <= 0) continue;
		out.push({ name: line.slice(0, i).trim().toLowerCase(), value: line.slice(i + 1).trim() });
	}
	return out;
}

/** The address in a From header ("Interac e-Transfer <notify@payments.interac.ca>"), lowercase. */
export function fromAddress(value) {
	const v = String(value ?? "");
	const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(v);
	const bare = /([^\s<>"]+@[^\s<>"]+)/.exec(v);
	return (angle?.[1] ?? bare?.[1] ?? "").toLowerCase();
}

const domainOf = (addr) => String(addr ?? "").toLowerCase().replace(/^.*@/, "").replace(/[>.\s]+$/, "");
const inOrg = (domain) => domain === ORG_DOMAIN || domain.endsWith(`.${ORG_DOMAIN}`);

/** One Authentication-Results header → { authserv, results: [{ method, result, props }] }. */
export function parseAuthResults(value) {
	// Comments in parentheses say nothing that counts ("google.com: domain of … designates …").
	let v = String(value ?? "");
	for (let i = 0; i < 5 && /\([^()]*\)/.test(v); i++) v = v.replace(/\([^()]*\)/g, " ");
	const parts = v.split(";").map((p) => p.trim()).filter(Boolean);
	const authserv = (parts.shift() ?? "").split(/\s+/)[0].toLowerCase();
	const results = [];
	for (const p of parts) {
		const m = /^([a-z0-9_-]+)\s*=\s*([a-z0-9_-]+)(.*)$/i.exec(p);
		if (!m) continue;
		const props = {};
		for (const [, k, val] of m[3].matchAll(/([a-z0-9_.-]+)\s*=\s*("[^"]*"|[^\s;]+)/gi)) props[k.toLowerCase()] = val.replace(/^"|"$/g, "");
		results.push({ method: m[1].toLowerCase(), result: m[2].toLowerCase(), props });
	}
	return { authserv, results };
}

/**
 * Whether a message is a genuine Interac notification: From is
 * @payments.interac.ca (one From header only), and the authentication results
 * Gmail put at the top of the message say SPF passed, a DKIM signature of
 * interac.ca passed, and DMARC passed for payments.interac.ca. Anything else is
 * refused: these emails are a favourite of phishers, and a forged message may
 * carry Authentication-Results headers of its own further down.
 * → { ok: true, from } or { ok: false, reason, from }.
 */
export function checkInterac(raw) {
	const headers = parseHeaders(raw);
	const froms = headers.filter((x) => x.name === "from");
	const from = fromAddress(froms[0]?.value);
	if (froms.length !== 1) return { ok: false, from, reason: froms.length ? "more than one From header" : "no From header" };
	if (domainOf(from) !== INTERAC_DOMAIN) return { ok: false, from, reason: `not sent from ${INTERAC_DOMAIN} (from ${from || "an unknown address"})` };
	// The topmost one is the one Gmail added on arrival; any below it came with the message.
	const top = headers.find((x) => x.name === "authentication-results");
	if (!top) return { ok: false, from, reason: "no authentication results on the message" };
	const ar = parseAuthResults(top.value);
	if (ar.authserv !== GMAIL_AUTHSERV) return { ok: false, from, reason: `authentication results weren't added by Gmail (${ar.authserv || "unknown"})` };
	const of = (method) => ar.results.filter((r) => r.method === method);
	const spf = of("spf");
	if (!spf.some((r) => r.result === "pass")) return { ok: false, from, reason: `SPF ${spf[0]?.result ?? "missing"}` };
	const dkim = of("dkim");
	const signedBy = (r) => domainOf(r.props["header.d"] ?? r.props["header.i"] ?? "");
	if (!dkim.some((r) => r.result === "pass" && inOrg(signedBy(r)))) {
		const got = dkim.map((r) => `${r.result}${signedBy(r) ? ` for ${signedBy(r)}` : ""}`).join(", ");
		return { ok: false, from, reason: `no passing DKIM signature from ${ORG_DOMAIN} (${got || "missing"})` };
	}
	const dmarc = of("dmarc");
	if (!dmarc.some((r) => r.result === "pass" && String(r.props["header.from"] ?? "").toLowerCase() === INTERAC_DOMAIN)) {
		return { ok: false, from, reason: `DMARC ${dmarc[0]?.result ?? "missing"}` };
	}
	return { ok: true, from };
}

// ---- what the notification says ----------------------------------------------------------------

/** Plain text from an HTML body, enough for the patterns below. */
export function htmlToText(html) {
	return String(html ?? "")
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d|table)>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;|&#160;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&#39;|&apos;|&rsquo;|&#8217;/gi, "'")
		.replace(/&quot;/gi, '"')
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&#36;/g, "$");
}

const clean = (s) =>
	String(s ?? "")
		.replace(/[‘’ʼ]/g, "'")
		.replace(/[   ]/g, " ")
		.replace(/[ \t]+/g, " ")
		.replace(/ *\r?\n */g, "\n");

/** "1,234.56", "1 234,56", "50" → cents (BigInt), or null. */
export function amountToCents(s) {
	let v = String(s ?? "").replace(/[\s$]/g, "");
	if (!/^\d[\d.,]*$/.test(v)) return null;
	if (/,\d{2}$/.test(v) && !/\.\d{2}$/.test(v)) v = v.replace(/\./g, "").replace(",", ".");
	else v = v.replace(/,/g, "");
	const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(v);
	if (!m) return null;
	return BigInt(m[1]) * 100n + BigInt((m[2] ?? "0").padEnd(2, "0"));
}

const AMOUNT = String.raw`\$\s?(\d[\d,]*(?:\.\d{2})?)`;
const AMOUNT_FR = String.raw`(\d[\d  .]*(?:,\d{2})?)\s?\$`;
const CUR = String.raw`(?:\s*\(?\b(CAD|USD)\b\)?)?`;
const RECEIVED_SUBJECT = [
	new RegExp(String.raw`you'?ve received ${AMOUNT}${CUR} from (.+?)(?: and (?:it|the money) has been| and it was|\s*$|\.\s*$)`, "i"),
	new RegExp(String.raw`vous avez re[çc]u ${AMOUNT_FR}${CUR} de (.+?)(?: et (?:ce montant|l'argent|il)|\s*$|\.\s*$)`, "i"),
];
const RECEIVED_BODY = [
	new RegExp(String.raw`([^\n]{1,140}?) (?:has )?sent you ${AMOUNT}${CUR}`, "i"),
	new RegExp(String.raw`([^\n]{1,140}?) vous a envoy[ée] ${AMOUNT_FR}${CUR}`, "i"),
];
const DEPOSITED = /automatically deposited|deposited automatically|has been deposited|d[ée]pos[ée] automatiquement|automatiquement d[ée]pos[ée]|a [ée]t[ée] d[ée]pos[ée]/i;
// Notifications about a transfer you sent (deposited, accepted, cancelled, reminders), or a request.
const OUTGOING = [
	/\byour (?:money )?transfer\b/i,
	/\btransfer (?:you sent|to [^\n]+ (?:was|has been))/i,
	/\byou sent\b/i,
	/\b(?:accepted|deposited) your\b/i,
	/\bvotre virement\b/i,
	/\bvous avez envoy[ée]\b/i,
	/\ba (?:accept[ée]|d[ée]pos[ée]) votre\b/i,
];

/** Sender names come after "Hi Marcus," or a line break: keep the last phrase. */
function tidyName(s) {
	const parts = clean(s).split(/[\n,:;!]|\.\s/);
	return parts[parts.length - 1].replace(/^(?:hi|hello|bonjour|dear)\s+\S+\s*/i, "").replace(/\s+/g, " ").trim();
}

/**
 * What an Interac notification says. `{ subject, text, html }` (text, or HTML
 * when there is no text part) →
 *   { kind: "received", deposited, amount_cents, currency, sender, reference, message }
 *   { kind: "outgoing" }   a transfer you sent, or one you asked for
 *   { kind: "other", reason }
 */
export function parseNotification({ subject = "", text = "", html = "" } = {}) {
	const subj = clean(subject).replace(/\n/g, " ").trim();
	const body = clean(text && text.trim() ? text : htmlToText(html));
	if (OUTGOING.some((re) => re.test(subj))) return { kind: "outgoing" };
	if (/\brequest(?:ed)? (?:money|\$)|\ba demand[ée]\b|demande de fonds/i.test(subj)) return { kind: "other", reason: "a money request, not a payment" };

	let amount = null;
	let currency = null;
	let sender = "";
	for (const re of RECEIVED_SUBJECT) {
		const m = re.exec(subj);
		if (m) {
			amount = amountToCents(m[1]);
			currency = m[2]?.toUpperCase() ?? null;
			sender = tidyName(m[3]);
			break;
		}
	}
	let bodyAmount = null;
	for (const re of RECEIVED_BODY) {
		const m = re.exec(body);
		if (m) {
			bodyAmount = amountToCents(m[2]);
			currency ??= m[3]?.toUpperCase() ?? null;
			if (!sender) sender = tidyName(m[1]);
			break;
		}
	}
	if (amount === null && bodyAmount === null) {
		if (OUTGOING.some((re) => re.test(body))) return { kind: "outgoing" };
		return { kind: "other", reason: "not a notice of money received" };
	}
	if (amount !== null && bodyAmount !== null && amount !== bodyAmount) return { kind: "other", reason: "the subject and the message give different amounts" };
	amount ??= bodyAmount;
	if (amount <= 0n) return { kind: "other", reason: "no amount" };
	if (!sender) return { kind: "other", reason: "no sender name" };

	const ref = /(?:reference(?: number| no\.?| #)?|num[ée]ro de r[ée]f[ée]rence)\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9-]{5,40})\b/i.exec(body);
	const msg = /^\s*(?:message(?: from [^:\n]{1,80})?|message de [^:\n]{1,80})\s*:\s*(.+)$/im.exec(body);
	const message = (msg?.[1] ?? "").trim();
	return {
		kind: "received",
		deposited: DEPOSITED.test(subj) || DEPOSITED.test(body),
		amount_cents: amount,
		currency: currency ?? "CAD",
		sender: sender.slice(0, 200),
		reference: (ref?.[1] ?? "").slice(0, 100),
		message: /^(?:n\/?a|none|aucun)$/i.test(message) ? "" : message.slice(0, 500),
	};
}

// ---- sender → customer ------------------------------------------------------------------------

/** A name as a key: lowercase, no accents or punctuation, single spaces ("JOHN  SMITH-JONES" → "john smith jones"). */
export function senderKey(name) {
	return String(name ?? "")
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

const STOP = new Set(["inc", "ltd", "llc", "corp", "co", "the", "and", "of", "ltee"]);
const tokens = (s) => new Set(senderKey(s).split(" ").filter((t) => t && !STOP.has(t)));

/**
 * A customer whose name or company is probably the sender's: the same name,
 * or every word of the shorter in the longer with at least two words shared
 * ("JOHN SMITH" and "John Smith Renovations"). Only when one customer fits;
 * the bank name often differs from the customer name, so a person confirms.
 * customers: [{ id, name, company }] → that customer, or null.
 */
export function guessCustomer(sender, customers) {
	const key = senderKey(sender);
	if (!key) return null;
	const exact = customers.filter((c) => senderKey(c.name) === key || (c.company && senderKey(c.company) === key));
	if (exact.length === 1) return exact[0];
	if (exact.length > 1) return null;
	const st = tokens(sender);
	const fits = (other) => {
		const ot = tokens(other);
		const [small, big] = st.size <= ot.size ? [st, ot] : [ot, st];
		if (small.size < 2) return false;
		for (const t of small) if (!big.has(t)) return false;
		return true;
	};
	const near = customers.filter((c) => fits(c.name) || (c.company && fits(c.company)));
	return near.length === 1 ? near[0] : null;
}

// ---- which invoices a transfer pays ---------------------------------------------------------

const MAX_SUBSET = 12;

/** Indexes of items (oldest first) whose amounts add up to `target`, at least `min` of them; or null. */
function subsetSum(amounts, target, { min = 1, max = 6 } = {}) {
	const n = Math.min(amounts.length, MAX_SUBSET);
	let found = null;
	const walk = (start, left, picked) => {
		if (found) return;
		if (left === 0n) {
			if (picked.length >= min) found = [...picked];
			return;
		}
		if (picked.length >= max) return;
		for (let i = start; i < n && !found; i++) {
			if (amounts[i] <= 0n || amounts[i] > left) continue;
			picked.push(i);
			walk(i + 1, left - amounts[i], picked);
			picked.pop();
		}
	};
	walk(0, target, []);
	return found;
}

const money = (c) => {
	const v = BigInt(c);
	return `$${(v / 100n).toLocaleString("en-CA")}.${String(v % 100n).padStart(2, "0")}`;
};

/**
 * Suggests which open invoices each unapplied transfer of one customer pays,
 * in this order: an invoice owing exactly the amount; several invoices whose
 * balances add up to it; part of an invoice that this transfer and others
 * from the customer pay together; else the oldest open invoices first (part
 * payment of the oldest, then the next), leaving what's more than they owe
 * unapplied. Transfers are taken oldest first, and each one's suggestion
 * lowers what is left on the invoices for the next, so two transfers that
 * add up to one invoice both go to it.
 *
 * transfers: [{ id, remaining_cents }] oldest first, one customer and currency.
 * invoices: [{ id, number, balance_cents }] that customer's open invoices in
 * that currency, oldest first (due date, then issue date).
 * → Map(transfer id → { allocations: [{ invoice_id, number, amount_cents }], left_cents, rule, reason })
 */
export function suggestAllocations(transfers, invoices) {
	const bal = new Map(invoices.map((i) => [String(i.id), BigInt(i.balance_cents)]));
	const out = new Map();
	const waiting = transfers.map((t) => ({ id: String(t.id), cents: BigInt(t.remaining_cents) }));
	for (let ti = 0; ti < waiting.length; ti++) {
		const t = waiting[ti];
		const open = invoices.filter((i) => bal.get(String(i.id)) > 0n);
		const take = (picks, rule, reason) => {
			let used = 0n;
			const allocations = picks.map(([inv, cents]) => {
				bal.set(String(inv.id), bal.get(String(inv.id)) - cents);
				used += cents;
				return { invoice_id: inv.id, number: inv.number, amount_cents: cents };
			});
			out.set(t.id, { allocations, left_cents: t.cents - used, rule, reason });
		};
		if (t.cents <= 0n) {
			take([], "none", "Nothing left to apply.");
			continue;
		}
		if (!open.length) {
			take([], "none", "This customer has no open invoices; it stays unapplied.");
			continue;
		}
		// 1. One invoice owing exactly this much.
		const exact = open.find((i) => bal.get(String(i.id)) === t.cents);
		if (exact) {
			const partPaid = bal.get(String(exact.id)) < BigInt(exact.balance_cents);
			take([[exact, t.cents]], "exact", partPaid ? `Pays the rest of ${exact.number}, with the transfer before it.` : `Same amount as ${exact.number}.`);
			continue;
		}
		// 2. Several invoices that add up to it.
		const amounts = open.map((i) => bal.get(String(i.id)));
		const several = subsetSum(amounts, t.cents, { min: 2 });
		if (several) {
			const picks = several.map((k) => [open[k], amounts[k]]);
			take(picks, "several", `Pays ${picks.map(([i]) => i.number).join(", ")} in full: they add up to ${money(t.cents)}.`);
			continue;
		}
		// 3. With later transfers from the same customer, pays one invoice exactly.
		const later = waiting.slice(ti + 1);
		let group = null;
		for (const inv of open) {
			const need = bal.get(String(inv.id)) - t.cents;
			if (need <= 0n) continue;
			const k = subsetSum(later.map((x) => x.cents), need, { min: 1, max: 4 });
			if (k) {
				group = { inv, count: k.length };
				break;
			}
		}
		if (group) {
			take([[group.inv, t.cents]], "split", `Part of ${group.inv.number}: with ${group.count === 1 ? "the next transfer" : `the next ${group.count} transfers`} from this customer it is paid in full.`);
			continue;
		}
		// 4. The oldest invoices first.
		let left = t.cents;
		const picks = [];
		for (const inv of open) {
			if (left === 0n) break;
			const b = bal.get(String(inv.id));
			const cents = left < b ? left : b;
			picks.push([inv, cents]);
			left -= cents;
		}
		const first = picks[0][0];
		const reason =
			picks.length === 1 && picks[0][1] < bal.get(String(first.id))
				? `Part payment on ${first.number}, the oldest open invoice.`
				: `Pays the oldest open invoices first${left > 0n ? `; ${money(left)} more than they owe stays unapplied` : ""}.`;
		take(picks, "oldest", reason);
	}
	return out;
}
