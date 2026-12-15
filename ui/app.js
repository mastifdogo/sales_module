// The Sales module's page. Ledger serves it at /m/sales/ inside a frame, with
// the same login, so API calls just work. Plain JavaScript, no build step.
"use strict";

const API = "/api/v1/m/sales";

// ---- helpers -----------------------------------------------------------------

async function api(path, { method = "GET", body } = {}) {
	const r = await fetch(API + path, {
		method,
		headers: body === undefined ? {} : { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (r.status === 204) return null;
	const data = await r.json().catch(() => ({}));
	if (!r.ok) {
		const e = data.error ?? {};
		const details = (e.details ?? []).map((d) => (d.field ? `${d.field}: ${d.message}` : d.message));
		throw new Error(details.length ? details.join("\n") : e.message || r.statusText);
	}
	return data;
}

/** h("div", {class: "x", onclick: fn}, "text", child, [more]) — text is always set as text, never HTML. */
function h(tag, attrs = {}, ...children) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs ?? {})) {
		if (v === undefined || v === null || v === false) continue;
		if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else if (k === "value") el.value = v;
		else if (k === "checked") el.checked = Boolean(v);
		else el.setAttribute(k, v === true ? "" : String(v));
	}
	for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
	return el;
}

const view = () => document.getElementById("view");
function render(...nodes) {
	view().replaceChildren(...nodes.flat(Infinity).filter((n) => n !== null && n !== undefined && n !== false));
}

let flashTimer;
let flashedAt = 0;
function flash(msg, kind = "ok") {
	const el = document.getElementById("flash");
	clearTimeout(flashTimer);
	flashedAt = msg ? Date.now() : 0;
	if (!msg) return void (el.hidden = true);
	el.textContent = msg;
	el.className = kind;
	el.hidden = false;
	if (kind === "ok") flashTimer = setTimeout(() => (el.hidden = true), 4000);
}
const fail = (e) => flash(e.message || String(e), "error");

/** Runs an async action with the button disabled; reports errors. */
async function busy(btn, fn) {
	if (btn) btn.disabled = true;
	try {
		await fn();
	} catch (e) {
		fail(e);
	} finally {
		if (btn) btn.disabled = false;
	}
}

function money(cents, currency) {
	const n = BigInt(cents ?? 0);
	const neg = n < 0n;
	const s = (neg ? -n : n).toString().padStart(3, "0");
	const int = s.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	return `${neg ? "-" : ""}$${int}.${s.slice(-2)}${currency ? " " + currency : ""}`;
}

/** Decimal text → bigint scaled by 10^scale, or null when it isn't a number. */
function parseDec(s, scale) {
	const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(String(s ?? "").trim().replaceAll(",", ""));
	if (!m || (m[2] === "" && !m[3]) || (m[3] ?? "").length > scale) return null;
	const n = BigInt((m[2] || "0") + (m[3] ?? "").padEnd(scale, "0"));
	return m[1] ? -n : n;
}
function divRound(a, b) {
	const q = a / b, r = a % b;
	return 2n * (r < 0n ? -r : r) >= b ? q + (a < 0n ? -1n : 1n) : q;
}
const fmtDec = (n, scale) => {
	const neg = BigInt(n) < 0n;
	const s = (neg ? -BigInt(n) : BigInt(n)).toString().padStart(scale + 1, "0");
	const frac = s.slice(-scale).replace(/0+$/, "");
	return (neg ? "-" : "") + s.slice(0, -scale) + (frac ? "." + frac : "");
};
const pct = (rate) => `${fmtDec(rate, 3)}%`;

function todayStr() {
	const d = new Date();
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function addDays(date, days) {
	const d = new Date(date + "T00:00:00Z");
	d.setUTCDate(d.getUTCDate() + Number(days));
	return d.toISOString().slice(0, 10);
}
const when = (ts) => (ts ? new Date(ts).toLocaleString() : "");

function badge(doc) {
	let s = doc.status;
	if (doc.overdue) s = "overdue";
	else if (doc.expired) s = "expired";
	else if (s === "posting") s = "draft";
	// Its entry is tagged "paid" in Ledger by a person or another module; Sales has no payment for it.
	if (doc.kind === "invoice" && doc.status === "open" && doc.paid_by_tag) return h("span", { class: "badge paid", title: "This invoice's journal entry is tagged paid in Ledger. No payment is recorded in Sales; take the tag off in Ledger to open it again." }, "paid (tagged in Ledger)");
	return h("span", { class: `badge ${s}` }, s);
}

/** Reads a form's named fields into an object (checkboxes as booleans). */
function formData(form) {
	const o = {};
	for (const el of form.elements) {
		if (!el.name) continue;
		o[el.name] = el.type === "checkbox" ? el.checked : el.value;
	}
	return o;
}

const field = (label, input, cls) => h("label", { class: cls }, h("span", {}, label), input);
const input = (name, value, attrs = {}) => h("input", { name, value: value ?? "", ...attrs });
const textarea = (name, value, attrs = {}) => {
	const t = h("textarea", { name, rows: 3, ...attrs });
	t.value = value ?? "";
	return t;
};
const select = (name, value, options, attrs = {}) =>
	h("select", { name, ...attrs }, options.map(([v, label]) => h("option", { value: v, selected: String(v) === String(value ?? "") }, label)));
const CURRENCY_OPTIONS = [["CAD", "CAD"], ["USD", "USD"]];
// Tables scroll sideways inside narrow panes instead of widening the page.
const scroll = (el) => h("div", { class: "scroll" }, el);
const table = (heads, rows, attrs = {}) =>
	scroll(h("table", attrs, h("thead", {}, h("tr", {}, heads.map((x) => (Array.isArray(x) ? h("th", { class: x[1] }, x[0]) : h("th", {}, x))))), h("tbody", {}, rows)));

function openDialog(...content) {
	const d = document.getElementById("dialog");
	d.replaceChildren(...content.flat());
	d.showModal();
	return d;
}
const closeDialog = () => document.getElementById("dialog").close();

/** Opens a file the server sent as base64 (the PDF). */
function saveBase64(filename, type, b64) {
	const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
	const url = URL.createObjectURL(new Blob([bytes], { type }));
	const a = h("a", { href: url, download: filename });
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * Toggle buttons for choosing taxes. `taxes` are the tax records; inactive
 * ones show only when already selected. get() returns the selected ids.
 */
function taxPicker(taxes, selected, onchange) {
	let chosen = new Set((selected ?? []).map(String));
	const el = h("span", { class: "chips" });
	const draw = () => {
		el.replaceChildren(
			...taxes
				.filter((t) => t.active || chosen.has(String(t.id)))
				.map((t) =>
					h(
						"button",
						{
							type: "button",
							class: chosen.has(String(t.id)) ? "chip on" : "chip",
							title: `${t.name} ${pct(t.rate)}`,
							"aria-pressed": chosen.has(String(t.id)) ? "true" : "false",
							onclick: () => {
								const k = String(t.id);
								chosen.has(k) ? chosen.delete(k) : chosen.add(k);
								draw();
								onchange?.();
							},
						},
						t.name,
					),
				),
		);
		if (!el.children.length) el.append(h("span", { class: "muted" }, "no taxes set up"));
	};
	draw();
	return {
		el,
		get: () => [...chosen],
		set(ids) {
			chosen = new Set((ids ?? []).map(String));
			draw();
		},
	};
}

// ---- document kinds ------------------------------------------------------------

const KINDS = {
	invoice: {
		label: "Invoice", plural: "invoices", title: "Invoices", date: "Issue date", due: "Due date",
		filters: [["", "All"], ["draft", "Drafts"], ["open", "Open"], ["overdue", "Overdue"], ["paid", "Paid"], ["void", "Void"]],
	},
	quote: {
		label: "Quote", plural: "quotes", title: "Quotes", date: "Date", due: "Valid until",
		filters: [["", "All"], ["pending", "Pending"], ["draft", "Drafts"], ["sent", "Sent"], ["accepted", "Accepted"], ["declined", "Declined"], ["expired", "Expired"], ["converted", "Invoiced"]],
	},
	estimate: {
		label: "Estimate", plural: "estimates", title: "Estimates", date: "Date", due: "Valid until",
		filters: [["", "All"], ["pending", "Pending"], ["draft", "Drafts"], ["sent", "Sent"], ["accepted", "Accepted"], ["declined", "Declined"], ["expired", "Expired"], ["converted", "Invoiced"]],
	},
};
const kindByPlural = Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [v.plural, k]));
const docHref = (d) => `#/${KINDS[d.kind].plural}/${d.id}`;

// ---- routing ---------------------------------------------------------------------

const routes = [
	[/^\/?$/, () => docList("invoice")],
	[/^\/(invoices|quotes|estimates)$/, (m, qs) => docList(kindByPlural[m[1]], qs)],
	[/^\/(invoices|quotes|estimates)\/new$/, (m, qs) => docForm(kindByPlural[m[1]], null, qs)],
	[/^\/(invoices|quotes|estimates)\/(\d+)$/, (m) => docView(kindByPlural[m[1]], m[2])],
	[/^\/(invoices|quotes|estimates)\/(\d+)\/edit$/, (m) => docForm(kindByPlural[m[1]], m[2])],
	[/^\/customers$/, () => customerList()],
	[/^\/customers\/new$/, () => customerForm(null)],
	[/^\/customers\/move$/, () => moveView()],
	[/^\/customers\/import\/(\d+)$/, (m) => importView(m[1])],
	[/^\/customers\/(\d+)$/, (m) => customerView(m[1])],
	[/^\/customers\/(\d+)\/edit$/, (m) => customerForm(m[1])],
	[/^\/projects$/, (m, qs) => projectList(qs)],
	[/^\/projects\/(\d+)$/, (m) => projectView(m[1])],
	[/^\/credit-memos$/, (m, qs) => creditMemoList(qs)],
	[/^\/credit-memos\/(\d+)$/, (m) => creditMemoView(m[1])],
	[/^\/categories$/, () => categoryList()],
	[/^\/payments$/, () => paymentsView()],
	[/^\/owing$/, () => owingView()],
];

// The view is the address after "#" (#/invoices/31), so Ledger's Back button
// steps through the views (Ledger ≥ 0.35.4) and the pages have no back links.
// Without it: what the link asked for (below), else the invoices.
async function route() {
	const [path, query] = (location.hash.length > 1 ? location.hash : openFromQuery()).slice(1).split("?");
	const qs = new URLSearchParams(query ?? "");
	const tab = (path.split("/")[1] || "invoices").toLowerCase();
	for (const a of document.querySelectorAll(".tabs:not(.subtabs) a")) a.classList.toggle("active", a.dataset.tab === tab);
	for (const [re, fn] of routes) {
		const m = re.exec(path);
		if (!m) continue;
		try {
			await fn(m, qs);
		} catch (e) {
			render(h("p", { class: "muted" }, "Couldn't load this page."));
			fail(e);
		}
		return;
	}
	render(h("h1", {}, "Not found"), h("p", {}, h("a", { href: "#/invoices" }, "See the invoices")));
}
const go = (hash) => (location.hash === hash ? route() : (location.hash = hash));
/** A table row that opens `hash` when clicked, or with Enter from the keyboard (the whole line is the link). */
const rowLink = (hash) => ({
	class: "click",
	tabindex: "0",
	role: "link",
	onclick: () => go(hash),
	onkeydown: (e) => e.key === "Enter" && go(hash),
});
// A message shown just before navigating (e.g. "Invoice saved") stays; older ones go.
window.addEventListener("hashchange", () => {
	if (Date.now() - flashedAt > 1000) flash(null);
	route();
});

// ---- document lists ----------------------------------------------------------------

const listState = {};
const PAGE_SIZE = 200; // documents fetched per page of a list

async function docList(kind, qs = new URLSearchParams()) {
	const K = KINDS[kind];
	const state = (listState[kind] ??= { status: "", q: "" });
	if (qs.has("status") && K.filters.some(([v]) => v === qs.get("status"))) state.status = qs.get("status");
	const isInvoice = kind === "invoice";
	const [summary, settings] = await Promise.all([isInvoice ? api("/summary") : null, api("/settings")]);

	const tbody = h("tbody");
	// The list comes a page at a time; "Show more" fetches the next one.
	const more = h("p", { class: "muted", hidden: true });
	const row = (d) =>
		h(
			"tr",
			rowLink(docHref(d)),
			h("td", {}, d.number),
			h("td", {}, d.customer_name, d.customer_company ? h("div", { class: "muted" }, d.customer_company) : null),
			h("td", {}, d.issue_date),
			h("td", {}, d.due_date),
			h("td", {}, badge(d), d.sent_at ? h("div", { class: "muted", title: when(d.sent_at) }, "emailed") : null),
			h("td", { class: "num" }, money(d.total_cents, d.currency)),
			isInvoice ? h("td", { class: "num" }, d.status === "void" ? "—" : money(BigInt(d.total_cents) - BigInt(d.paid_cents))) : null,
		);
	let shown = 0;
	let asked = 0; // only the latest search or filter fills the table
	const load = async (offset = 0) => {
		const mine = offset === 0 ? ++asked : asked;
		const page = await api(`/${K.plural}?${new URLSearchParams({ status: state.status, q: state.q, limit: PAGE_SIZE, offset })}`);
		if (mine !== asked) return;
		const rows = page.data.map(row);
		if (offset === 0) tbody.replaceChildren(...(rows.length ? rows : [h("tr", {}, h("td", { colspan: 7, class: "muted" }, state.q || state.status ? `No matching ${K.plural}.` : `No ${K.plural} yet.`))]));
		else tbody.append(...rows);
		shown = offset + page.data.length;
		const total = Number(page.total ?? shown);
		more.hidden = !page.has_more;
		more.replaceChildren(
			`Showing ${shown.toLocaleString()} of ${total.toLocaleString()} ${K.plural}. `,
			h("button", { type: "button", onclick: (e) => busy(e.currentTarget, () => load(shown)) }, "Show more"),
		);
	};

	const seg = h("div", { class: "seg" });
	for (const [v, label] of K.filters) {
		const b = h("button", { class: state.status === v ? "on" : "" }, label);
		b.onclick = () => {
			state.status = v;
			for (const x of seg.children) x.classList.toggle("on", x === b);
			load().catch(fail);
		};
		seg.append(b);
	}
	let t;
	const search = input("q", state.q, { type: "search", placeholder: "Search number, customer, PO" });
	search.oninput = () => {
		clearTimeout(t);
		t = setTimeout(() => ((state.q = search.value.trim()), load().catch(fail)), 250);
	};

	const cards = [];
	for (const c of summary?.currencies ?? []) {
		cards.push(
			h("div", { class: "card" }, h("div", { class: "label" }, `Outstanding ${c.currency} (${c.open_count})`), h("div", { class: "value" }, money(c.outstanding_cents))),
			h("div", { class: "card" }, h("div", { class: "label" }, `Overdue ${c.currency} (${c.overdue_count})`), h("div", { class: "value", style: Number(c.overdue_cents) ? "color:var(--warn)" : "" }, money(c.overdue_cents))),
			h("div", { class: "card" }, h("div", { class: "label" }, `Received ${c.currency}, last 30 days`), h("div", { class: "value" }, money(c.paid_30d_cents))),
		);
	}
	const hints = [];
	if (isInvoice) {
		if (!settings.business_name) hints.push(h("li", {}, settingsLink("Add your business details"), " (and GST number) so they appear on invoices."));
		if (!settings.email_ready) hints.push(h("li", {}, settings.email.problem, " ", settingsLink("Email settings"), "."));
		if (Number(summary.customers) === 0) hints.push(h("li", {}, h("a", { href: "#/customers/new" }, "Add your first customer"), "."));
	}

	render(
		h(
			"h1",
			{},
			K.title,
			h("span", { class: "spacer" }),
			isInvoice ? h("button", { onclick: () => matchDepositsDialog({}, () => docList(kind).catch(fail)) }, "Find matching deposits") : null,
			h("a", { class: "button primary", href: `#/${K.plural}/new` }, `+ New ${K.label.toLowerCase()}`),
		),
		hints.length ? h("ul", { class: "muted" }, hints) : null,
		cards.length ? h("div", { class: "cards" }, cards) : null,
		h("div", { class: "filters" }, seg, search),
		scroll(
			h(
				"table",
				{},
				h(
					"thead",
					{},
					h("tr", {}, ["Number", "Customer", K.date, K.due, "Status"].map((x) => h("th", {}, x)), h("th", { class: "right" }, "Total"), isInvoice ? h("th", { class: "right" }, "Balance") : null),
				),
				tbody,
			),
		),
		more,
	);
	await load();
}

// ---- document editor --------------------------------------------------------------

/** How a credit memo reads on an invoice line: "Credit CM-0001 · Damaged tiles · 2026-11-19". */
const creditLabel = (it) => [`Credit ${it.reference || "memo"}`, it.description, it.date].filter(Boolean).join(" · ");
/** A credit memo's invoice line: its own line, a negative amount, no taxes (the memo took it off revenue only). */
const creditLine = (it) => ({ description: creditLabel(it).slice(0, 1000), quantity_text: "1", unit_price_cents: it.amount_cents, tax_ids: [], billed_ledger_line_ids: [it.line_id] });

/**
 * Asks whether to apply a customer's unapplied credit memos to the invoice
 * being written. `done(lines, items)` gets the lines for the ticked ones.
 */
function applyCreditsDialog(customerName, currency, credits, done) {
	const boxes = credits.map((it) => h("input", { type: "checkbox", checked: true, "aria-label": `Apply ${creditLabel(it)}` }));
	const total = h("strong");
	const apply = h("button", { type: "button", class: "primary" }, "Apply credits");
	const update = () => {
		const c = credits.filter((it, i) => boxes[i].checked);
		total.textContent = `${c.length} of ${credits.length} selected · ${money(c.reduce((n, i) => n + BigInt(i.amount_cents), 0n), currency)}`;
		apply.disabled = c.length === 0;
	};
	for (const b of boxes) b.onchange = update;
	apply.onclick = () => {
		const c = credits.filter((it, i) => boxes[i].checked);
		closeDialog();
		done(c.map(creditLine), credits);
	};
	const sum = credits.reduce((n, i) => n - BigInt(i.amount_cents), 0n);
	openDialog(
		h("h2", {}, "Apply credits?"),
		h("p", {}, `${customerName} has ${credits.length === 1 ? "an unapplied credit" : `${credits.length} unapplied credits`} of ${money(sum, currency)} in total. Apply ${credits.length === 1 ? "it" : "them"} to this invoice?`),
		h("p", { class: "hint" }, "Each credit becomes a line of its own, taken off the invoice. You can also add them later with “+ Billable items”."),
		scroll(
			h(
				"table",
				{},
				h("thead", {}, h("tr", {}, h("th"), h("th", {}, "Date"), h("th", {}, "Credit"), h("th", { class: "right" }, "Amount"))),
				h(
					"tbody",
					{},
					credits.map((it, i) =>
						h("tr", {}, h("td", {}, boxes[i]), h("td", {}, it.date), h("td", {}, it.reference || "Credit memo", it.description ? h("div", { class: "muted" }, it.description) : null), h("td", { class: "num" }, money(it.amount_cents, currency))),
					),
				),
			),
		),
		h("p", {}, total),
		h("div", { class: "actions" }, apply, h("button", { type: "button", onclick: closeDialog }, "Not now")),
	);
	update();
}

async function docForm(kind, idOrNull, qs = new URLSearchParams()) {
	const K = KINDS[kind];
	const [settings, customers, taxes, cats, existing] = await Promise.all([
		api("/settings"),
		api("/customers"),
		api("/taxes"),
		api("/categories"),
		idOrNull ? api(`/${K.plural}/${idOrNull}`) : null,
	]);
	const editable = kind === "invoice" ? ["draft"] : ["draft", "sent"];
	if (existing && !editable.includes(existing.status)) return go(docHref(existing));
	if (customers.data.length === 0 && !existing) {
		return render(h("h1", {}, `New ${K.label.toLowerCase()}`), h("p", {}, "Add a customer first. ", h("a", { class: "button primary", href: "#/customers/new" }, "+ New customer")));
	}
	// A draft for a customer archived since stays theirs: the list leaves archived customers out.
	if (existing && !customers.data.some((c) => String(c.id) === String(existing.customer_id))) customers.data.push(await api(`/customers/${existing.customer_id}`));
	const custById = new Map(customers.data.map((c) => [String(c.id), c]));
	const catById = new Map(cats.data.map((c) => [String(c.id), c]));
	const doc = existing ?? { customer_id: qs.get("customer") ?? "", project_id: qs.get("project") ?? null, issue_date: todayStr(), due_date: "", currency: "", po_number: "", notes: "", lines: [] };
	// The customer's projects: active ones, plus the one this document is already on.
	const projectSel = select("project_id", "", [["", "— none —"]]);
	const projectField = field("Project", projectSel);
	const loadProjects = async (keep) => {
		const cid = customerSel.value;
		const list = cid ? (await api(`/projects?${new URLSearchParams({ customer_id: cid })}`)).data : [];
		const shown = list.filter((p) => p.status === "active" || String(p.id) === String(keep ?? ""));
		projectSel.replaceChildren(...[["", "— none —"], ...shown.map((p) => [String(p.id), p.status === "closed" ? `${p.name} (closed)` : p.name])].map(([v, l]) => h("option", { value: v }, l)));
		projectSel.value = shown.some((p) => String(p.id) === String(keep ?? "")) ? String(keep) : "";
		projectField.hidden = shown.length === 0;
	};

	const form = h("form", { autocomplete: "off" });
	const customerSel = select("customer_id", doc.customer_id, [["", "Choose a customer…"], ...customers.data.map((c) => [c.id, c.company ? `${c.name} (${c.company})` : c.name])], { required: true });
	const issue = input("issue_date", doc.issue_date, { type: "date", required: true });
	const due = input("due_date", doc.due_date, { type: "date" });
	const cur = select("currency", doc.currency || custById.get(String(doc.customer_id))?.currency || settings.default_currency, CURRENCY_OPTIONS);
	let dueTouched = Boolean(existing);
	due.oninput = () => (dueTouched = true);
	const days = () => {
		const c = custById.get(customerSel.value);
		return kind === "invoice" ? (c?.terms_days ?? settings.default_terms_days) : settings[`${kind}_valid_days`];
	};
	const syncDue = () => {
		if (!dueTouched && issue.value) due.value = addDays(issue.value, days());
	};
	/** Taxes a line gets by default: its category's, else the customer's, else the defaults. */
	const defaultTaxes = (catId) => {
		const cat = catById.get(String(catId ?? ""));
		const c = custById.get(customerSel.value);
		return cat?.tax_ids ?? c?.tax_ids ?? settings.default_tax_ids;
	};
	customerSel.onchange = () => {
		loadProjects(null).catch(fail);
		offerCredits();
		const c = custById.get(customerSel.value);
		if (c && !existing) cur.value = c.currency;
		syncDue();
		for (const row of linesBody.children) if (!row._touched) row._taxes.set(defaultTaxes(row.querySelector("[name=category_id]").value));
		recalc();
	};
	issue.oninput = syncDue;
	cur.onchange = () => (recalc(), offerCredits());
	syncDue();

	// A new invoice for a customer with credit memos not applied yet: offer them, once per
	// customer and currency (a person who says "Not now" isn't asked again on this form).
	const offered = new Set();
	const offerCredits = () => {
		if (kind !== "invoice" || existing || !customerSel.value) return;
		const cid = customerSel.value;
		const currency = cur.value;
		const key = `${cid}|${currency}`;
		if (offered.has(key)) return;
		offered.add(key);
		api(`/customers/${cid}/billable?${new URLSearchParams({ currency })}`)
			.then((r) => {
				// The person may have moved on while this was asked.
				if (customerSel.value !== cid || cur.value !== currency) return;
				const onForm = new Set([...linesBody.children].flatMap((tr) => tr._billed ?? []));
				const credits = r.items.filter((it) => it.credit && !onForm.has(String(it.line_id)));
				if (!credits.length) return;
				const c = custById.get(cid);
				applyCreditsDialog(c?.name ?? "This customer", currency, credits, (lines, items) => {
					for (const it of items) billableById.set(String(it.line_id), it);
					for (const l of lines) addLine(l);
					recalc();
					flash(`${lines.length} credit${lines.length === 1 ? "" : "s"} applied.`);
				});
			})
			.catch(() => {}); // the "+ Billable items" button still lists them
	};

	const catOptions = (selected) => [["", "— none —"], ...cats.data.filter((c) => c.active || String(c.id) === String(selected ?? "")).map((c) => [c.id, c.name])];
	const linesBody = h("tbody");
	const totals = h("tbody");
	// Billable items seen in this form (line id → item, with its tags and rate items),
	// for the description choices of lines that bill them.
	const billableById = new Map();
	const addLine = (l = {}) => {
		const catSel = select("category_id", l.category_id ?? "", catOptions(l.category_id));
		const picker = taxPicker(taxes.data, l.tax_ids ?? defaultTaxes(l.category_id), () => ((row._touched = true), recalc()));
		const billedIds = (l.billed_ledger_line_ids ?? []).map(String);
		const desc = textarea("description", l.description ?? "", { rows: 1, placeholder: "Description", required: true });
		const fromTag = h("span");
		const row = h(
			"tr",
			{},
			h("td", { class: "cat", "data-label": "Category" }, catSel),
			h(
				"td",
				{ class: "desc" },
				desc,
				fromTag,
				billedIds.length
					? h("div", { class: "hint" }, `Bills ${billedIds.length} billable item${billedIds.length === 1 ? "" : "s"} from Ledger`, l.rate_tag_id ? " · description from its item tag" : "")
					: null,
			),
			h("td", { class: "qty", "data-label": "Qty" }, input("quantity", l.quantity_text ?? "1", { inputmode: "decimal" })),
			h("td", { class: "price", "data-label": "Unit price" }, input("unit_price", l.unit_price_cents !== undefined ? fmtDec(l.unit_price_cents, 2) : "", { inputmode: "decimal", placeholder: "0.00" })),
			h("td", { class: "tax", "data-label": "Taxes" }, picker.el),
			h("td", { class: "amount num" }, ""),
			h("td", { class: "rm" }, h("button", { type: "button", class: "link", title: "Remove line", "aria-label": "Remove line", onclick: () => (row.remove(), recalc()) }, "✕")),
		);
		row._taxes = picker;
		row._billed = billedIds;
		row._rate = l.rate_tag_id ? String(l.rate_tag_id) : null;
		// A line billing costs from Ledger takes its description from their tags (a
		// dropdown of every tag on those entries), unless it came from a rate item:
		// then it is that item's description.
		row._tagChoices = () => {
			if (!billedIds.length || row._rate) return;
			const tags = [...new Set(billedIds.flatMap((id) => billableById.get(id)?.tags ?? []))].sort();
			if (!tags.length) return fromTag.replaceChildren();
			const sel = select("description_tag", "", [["", "Description from a tag…"], ...tags.map((t) => [t, t])], { "aria-label": "Description from a tag", "data-no-resize": "" });
			sel.onchange = () => {
				if (!sel.value) return;
				// "vendor: Hydro One" → "Hydro One"; a plain tag as it is.
				const i = sel.value.indexOf(": ");
				desc.value = i < 0 ? sel.value : sel.value.slice(i + 2);
				sel.value = "";
				recalc();
			};
			fromTag.replaceChildren(h("div", {}, sel));
		};
		row._tagChoices();
		row._touched = Boolean(existing && l.description !== undefined);
		catSel.onchange = () => {
			if (!row._touched || catById.get(catSel.value)?.tax_ids) picker.set(defaultTaxes(catSel.value));
			recalc();
		};
		row.oninput = recalc;
		linesBody.append(row);
	};
	function readLines() {
		return [...linesBody.children].map((tr) => {
			const get = (n) => tr.querySelector(`[name="${n}"]`).value;
			return { category_id: get("category_id") || null, description: get("description"), quantity: get("quantity"), unit_price: get("unit_price"), tax_ids: tr._taxes.get(), billed_ledger_line_ids: tr._billed, rate_tag_id: tr._rate };
		});
	}
	function recalc() {
		let subtotal = 0n;
		const byTax = new Map();
		for (const [i, l] of readLines().entries()) {
			const q = parseDec(l.quantity, 3), p = parseDec(l.unit_price, 2);
			const amount = q !== null && p !== null ? divRound(q * p, 1000n) : null;
			linesBody.children[i].querySelector(".amount").textContent = amount === null ? "—" : money(amount);
			if (amount === null) continue;
			subtotal += amount;
			for (const tid of l.tax_ids) byTax.set(tid, (byTax.get(tid) ?? 0n) + amount);
		}
		let tax = 0n;
		const rows = [h("tr", {}, h("td", {}, "Subtotal"), h("td", { class: "num" }, money(subtotal)))];
		for (const t of taxes.data) {
			const base = byTax.get(String(t.id));
			if (base === undefined) continue;
			const amount = divRound(base * BigInt(t.rate), 100000n);
			tax += amount;
			rows.push(h("tr", {}, h("td", {}, `${t.name} ${pct(t.rate)}`), h("td", { class: "num" }, money(amount))));
		}
		rows.push(h("tr", { class: "total" }, h("td", {}, "Total"), h("td", { class: "num" }, money(subtotal + tax, cur.value))));
		totals.replaceChildren(...rows);
	}
	(doc.lines.length ? doc.lines : [{}]).forEach((l) => addLine(l));
	recalc();
	// A saved draft's billed lines: look up their items' tags for the description dropdowns.
	if (kind === "invoice" && existing && doc.lines.some((l) => (l.billed_ledger_line_ids ?? []).length && !l.rate_tag_id)) {
		api(`/customers/${doc.customer_id}/billable?${new URLSearchParams({ currency: doc.currency, invoice: existing.id })}`)
			.then((r) => {
				for (const it of r.items) billableById.set(String(it.line_id), it);
				for (const tr of linesBody.children) tr._tagChoices?.();
			})
			.catch(() => {});
	}
	await loadProjects(doc.project_id ?? null);
	offerCredits();

	const save = async (btn, then) =>
		busy(btn, async () => {
			if (!form.reportValidity()) return;
			const body = { customer_id: customerSel.value, project_id: projectSel.value || null, issue_date: issue.value, due_date: due.value, currency: cur.value, po_number: form.po_number.value, notes: form.notes.value, lines: readLines() };
			let saved = existing ? await api(`/${K.plural}/${existing.id}`, { method: "PUT", body }) : await api(`/${K.plural}`, { method: "POST", body });
			if (then === "issue") saved = await api(`/invoices/${saved.id}/issue`, { method: "POST" });
			go(docHref(saved));
			flash(then === "issue" ? `Invoice ${saved.number} issued.` : `${K.label} ${saved.number} saved.`);
		});

	form.onsubmit = (e) => (e.preventDefault(), save(e.submitter, null));
	form.append(
		h(
			"div",
			{ class: "grid" },
			field("Customer", customerSel),
			field(K.date, issue),
			field(K.due, due),
			field("Currency", cur),
			field("PO number", input("po_number", doc.po_number, { maxlength: 100 })),
			projectField,
		),
		h("h2", {}, "Lines"),
		h(
			"table",
			{ class: "lines" },
			h("thead", {}, h("tr", {}, h("th", {}, "Category"), h("th", {}, "Description"), h("th", {}, "Qty"), h("th", {}, "Unit price"), h("th", {}, "Taxes"), h("th", { class: "right" }, "Amount"), h("th"))),
			linesBody,
		),
		h(
			"div",
			{ class: "actions" },
			h("button", { type: "button", onclick: () => (addLine(), recalc()) }, "+ Add line"),
			kind === "invoice"
				? h(
						"button",
						{
							type: "button",
							onclick: () => {
								if (!customerSel.value) return flash("Choose a customer first.", "error");
								const onForm = new Set([...linesBody.children].flatMap((tr) => tr._billed ?? []));
								billableDialog({ customerId: customerSel.value, currency: cur.value, invoiceId: existing?.id ?? null, projectId: projectSel.value || null, skip: onForm }, (lines, items) => {
									for (const it of items) billableById.set(String(it.line_id), it);
									// An empty first line is replaced rather than left above them.
									const first = linesBody.children[0];
									if (linesBody.children.length === 1 && !first.querySelector("[name=description]").value && !first.querySelector("[name=unit_price]").value) first.remove();
									for (const l of lines) addLine(l);
									recalc();
								});
							},
						},
						"+ Billable items",
					)
				: null,
			cats.data.length ? null : h("span", { class: "hint" }, h("a", { href: "#/categories" }, "Add categories"), " to track sales to revenue accounts."),
		),
		h("table", { class: "totals" }, totals),
		field(`Notes (shown on the ${K.label.toLowerCase()})`, textarea("notes", doc.notes, { rows: 3, maxlength: 5000 })),
		h(
			"div",
			{ class: "actions" },
			h("button", { class: "primary", type: "submit" }, kind === "invoice" ? "Save draft" : "Save"),
			kind === "invoice" ? h("button", { type: "button", onclick: (e) => save(e.currentTarget, "issue") }, "Save & issue") : null,
			h("a", { class: "button", href: existing ? docHref(existing) : `#/${K.plural}` }, "Cancel"),
		),
	);
	render(h("h1", {}, existing ? `Edit ${existing.number}` : `New ${K.label.toLowerCase()}`), form);
}

/**
 * A customer's billable items (posted in Ledger to the billable-items accounts
 * and tagged with them): tick any of them, then add them as one line or each
 * as its own line. `done(lines)` gets the new lines.
 */
async function billableDialog({ customerId, currency, invoiceId, projectId = null, skip }, done) {
	const body = h("div", {}, h("p", { class: "muted" }, "Looking for billable items…"));
	openDialog(h("h2", {}, "Billable items"), body);
	let r;
	let markupDefault = 0;
	try {
		const [found, settings] = await Promise.all([
			api(`/customers/${customerId}/billable?${new URLSearchParams({ currency, ...(invoiceId ? { invoice: invoiceId } : {}) })}`),
			api("/settings").catch(() => ({})),
		]);
		r = found;
		markupDefault = Number(settings.billable_markup_percent) > 0 ? Number(settings.billable_markup_percent) : 0;
	} catch (e) {
		body.replaceChildren(h("p", { style: "color:var(--danger)" }, e.message), h("div", { class: "actions" }, h("button", { type: "button", onclick: closeDialog }, "Close")));
		return;
	}
	const items = r.items.filter((i) => !skip.has(i.line_id));
	const notes = r.problems.map((p) => h("p", { style: "color:var(--warn)" }, p));
	if (items.length === 0) {
		body.replaceChildren(
			...notes,
			h(
				"p",
				{ class: "muted" },
				`No unbilled ${currency} items or credits for this customer. Post costs to ${r.clearing ? `${r.clearing.code} ${r.clearing.name}` : r.accounts.join(", ")}${r.clearing && r.accounts.length > 1 ? " (or the other accounts in Settings → Sales → Accounts)" : ""} in Ledger and tag the entry with this customer to bill them here; credit memos (Credit memos tab) show up here too.`,
			),
			h("div", { class: "actions" }, h("button", { type: "button", onclick: closeDialog }, "Close")),
		);
		return;
	}
	// On a project's invoice, its own costs and unassigned ones are ticked; another project's aren't.
	const mine = (it) => !projectId || it.project_id === null || String(it.project_id) === String(projectId);
	const boxes = items.map((it) => h("input", { type: "checkbox", checked: mine(it), "aria-label": `Bill ${it.description || it.date}` }));
	const total = h("strong");

	// Price: at cost, or with a markup (0.26.0). Starts from Settings → Sales → Accounts; chosen
	// for each invoice. Credits are never marked up. Posting puts the markup on revenue.
	const pricing = select("pricing", markupDefault > 0 ? "markup" : "cost", [["cost", "At cost"], ["markup", "With markup"]], { "aria-label": "Price" });
	const markupIn = input("markup", String(markupDefault || 10), { type: "number", min: "0", max: "1000", step: "any", style: "width:6rem", "aria-label": "Markup percent" });
	const markupBox = h("span", {}, markupIn, " %");
	const markup = () => {
		const m = Number(markupIn.value);
		return pricing.value === "markup" && Number.isFinite(m) && m > 0 ? Math.min(m, 1000) : 0;
	};
	// A cost's price with the markup chosen, in whole cents (a price left empty stays empty).
	const priced = (cents) => (cents === undefined || cents === null || cents === "" ? cents : String(Math.round((Number(cents) * (100 + markup())) / 100)));
	const withMarkup = (line) => ({ ...line, unit_price_cents: priced(line.unit_price_cents) });

	// Filters: a tag (from Ledger) and a date range. Only what's shown can be added.
	const tagNames = [...new Set(items.flatMap((it) => it.tags ?? []))].sort();
	const tagSel = select("tag", "", [["", "Any tag"], ...tagNames.map((t) => [t, t]), ["__none__", "No tags"]], { "aria-label": "Filter by tag" });
	const dates = items.map((it) => it.date).sort();
	const from = input("from", "", { type: "date", min: dates[0], max: dates.at(-1), "aria-label": "From date" });
	const to = input("to", "", { type: "date", min: dates[0], max: dates.at(-1), "aria-label": "To date" });
	const shown = (it) =>
		(!tagSel.value || (tagSel.value === "__none__" ? (it.tags ?? []).length === 0 : (it.tags ?? []).includes(tagSel.value))) &&
		(!from.value || it.date >= from.value) &&
		(!to.value || it.date <= to.value);
	const rows = [];
	const chosen = () => items.filter((it, i) => boxes[i].checked && shown(it));
	const update = () => {
		let visible = 0;
		items.forEach((it, i) => {
			rows[i].hidden = !shown(it);
			if (!rows[i].hidden) visible++;
		});
		const c = chosen();
		const nRates = useRates.checked ? c.reduce((n, i) => n + (i.rates ?? []).length, 0) : 0;
		const atCost = c.reduce((n, i) => n + BigInt(i.amount_cents), 0n);
		const billed = c.reduce((n, i) => n + BigInt(i.credit ? i.amount_cents : priced(i.amount_cents)), 0n);
		total.textContent = `${c.length} of ${visible} shown selected${visible < items.length ? ` (${items.length - visible} hidden by the filters)` : ""} · ${money(atCost, currency)}${billed !== atCost ? ` at cost, about ${money(billed, currency)} with ${markup()}% markup` : ""}${nRates ? ` · ${nRates} line${nRates === 1 ? "" : "s"} from item tags` : ""}`;
		markupBox.hidden = pricing.value !== "markup";
		for (const b of buttons) b.disabled = c.length === 0;
		all.checked = visible > 0 && items.every((it, i) => !shown(it) || boxes[i].checked);
	};
	tagSel.onchange = from.onchange = to.onchange = pricing.onchange = () => update();
	markupIn.oninput = () => update();
	const clear = h("button", { type: "button", class: "link", onclick: () => ((tagSel.value = ""), (from.value = ""), (to.value = ""), update()) }, "Clear filters");
	const label = (it) => (it.credit ? creditLabel(it) : [it.description || "Billable item", it.date].join(" · "));
	// Costs with rate items in Ledger (tag "rate": what was counted, how many, at what
	// rate) can fill one line per item instead: its description, quantity and rate.
	const hasRates = items.some((it) => (it.rates ?? []).length);
	const useRates = h("input", { type: "checkbox", checked: hasRates, onchange: () => update() });
	const qtyText = (v) => (v === null || v === undefined ? "1" : String(Number(Number(v).toFixed(3))));
	const rateLines = (it) =>
		it.rates.map((r) => ({
			description: (r.description || it.description || "Billable item").slice(0, 1000),
			quantity_text: r.quantity === null ? "1" : qtyText(r.quantity),
			// No rate on the item: the cost spread over its quantity when it's the only item;
			// otherwise left for a person to fill in.
			unit_price_cents:
				r.rate_cents ?? (it.rates.length === 1 ? (r.quantity === null ? it.amount_cents : String(Math.round(Number(it.amount_cents) / Number(qtyText(r.quantity))))) : undefined),
			billed_ledger_line_ids: [it.line_id],
			rate_tag_id: r.id,
		}));
	// Split what's chosen: costs filled from their rate items, and the rest.
	const split = (c) => {
		const credits = c.filter((i) => i.credit);
		const costs = c.filter((i) => !i.credit);
		const byRates = useRates.checked ? costs.filter((i) => (i.rates ?? []).length) : [];
		return { byRates, credits, rest: costs.filter((i) => !byRates.includes(i)) };
	};
	const buttons = [
		h("button", {
			type: "button",
			class: "primary",
			onclick: () => {
				const { byRates, credits, rest: c } = split(chosen());
				const out = byRates.flatMap(rateLines).map(withMarkup);
				if (c.length) {
					const sum = c.reduce((n, i) => n + BigInt(i.amount_cents), 0n);
					const description = c.length === 1 ? label(c[0]) : ["Billable items:", ...c.map((i) => `• ${label(i)} – ${money(i.amount_cents, currency)}`)].join("\n").slice(0, 1000);
					out.push({ description, quantity_text: "1", unit_price_cents: priced(sum.toString()), billed_ledger_line_ids: c.map((i) => i.line_id) });
				}
				out.push(...credits.map(creditLine));
				closeDialog();
				done(out, items);
			},
		}, "Add as one line"),
		h("button", {
			type: "button",
			onclick: () => {
				const byItem = new Set(split(chosen()).byRates);
				closeDialog();
				done(
					chosen().flatMap((i) => (i.credit ? [creditLine(i)] : byItem.has(i) ? rateLines(i).map(withMarkup) : [{ description: label(i), quantity_text: "1", unit_price_cents: priced(i.amount_cents), billed_ledger_line_ids: [i.line_id] }])),
					items,
				);
			},
		}, "Add each as its own line"),
	];
	const all = h("input", { type: "checkbox", checked: true, "aria-label": "Select all shown", onchange: (e) => (items.forEach((it, i) => shown(it) && (boxes[i].checked = e.target.checked)), update()) });
	for (const b of boxes) b.onchange = update;
	// replaceChildren() would show a null as the text "null": only real nodes.
	const parts = [
		...notes,
		h("p", { class: "hint" }, "Costs posted in Ledger and tagged with this customer, not invoiced yet, and the customer's credit memos not applied yet (each its own line, taken off the invoice). Items from Sales' clearing accounts are taken back out of them when the invoice is posted."),
		h(
			"div",
			{ class: "filters" },
			tagNames.length ? field("Tag", tagSel) : null,
			field("From", from),
			field("To", to),
			h("div", { style: "align-self:end" }, clear),
		),
		h("div", { class: "filters" }, field("Price", pricing), h("div", { style: "align-self:end" }, markupBox)),
		hasRates
			? h(
					"label",
					{ class: "check" },
					useRates,
					h("span", {}, "Use item tags to fill the lines: a cost with items (description, quantity and rate, tagged in Ledger) becomes one line per item"),
				)
			: null,
		scroll(
			h(
				"table",
				{},
				h("thead", {}, h("tr", {}, h("th", {}, all), h("th", {}, "Date"), h("th", {}, "Item"), h("th", { class: "right" }, "Amount"))),
				h(
					"tbody",
					{},
					items.map((it, i) =>
						(rows[i] = h(
							"tr",
							{},
							h("td", {}, boxes[i]),
							h("td", {}, it.date),
							h(
								"td",
								{},
								it.credit ? h("span", { class: "badge applied", style: "margin-right:0.25rem" }, "credit") : null,
								it.description || "(no description)",
								h("div", { class: "muted" }, `${it.account_code} ${it.account_name}${it.reference ? ` · ref ${it.reference}` : ""}${it.project_name ? ` · project ${it.project_name}` : ""}`),
								(it.tags ?? []).length ? h("div", {}, it.tags.map((t) => h("span", { class: "badge draft", style: "margin-right:0.25rem" }, t))) : null,
								(it.rates ?? []).length
									? h(
											"div",
											{ class: "muted" },
											it.rates.map((r) =>
												h(
													"div",
													{},
													"Item: ",
													r.description || "(no description)",
													r.quantity !== null ? ` · ${qtyText(r.quantity)}${r.unit ? ` ${r.unit}` : ""}` : "",
													r.rate_cents !== null ? ` × ${money(r.rate_cents, currency)}` : "",
													r.amount_cents !== null ? ` = ${money(r.amount_cents, currency)}` : "",
												),
											),
										)
									: null,
							),
							h("td", { class: "num" }, money(it.amount_cents, currency)),
						)),
					),
				),
			),
		),
		h("p", {}, total),
		h("div", { class: "actions" }, ...buttons, h("button", { type: "button", onclick: closeDialog }, "Cancel")),
	];
	body.replaceChildren(...parts.filter(Boolean));
	update();
}

/** Root mode: set a document's status to anything, without Sales' usual rules. */
function rootStatusDialog(doc, statuses, path, done) {
	const sel = select("status", doc.status, statuses.map((s) => [s, s]));
	const form = h(
		"form",
		{ method: "dialog" },
		h("h2", {}, h("span", { class: "rootmark" }, "Root"), ` Status of ${doc.number}`),
		h("p", { class: "hint" }, "Changes only the status Sales shows; nothing is posted or reversed in the books. Ledger's root log can undo it."),
		field("Status", sel),
		h("div", { class: "actions" }, h("button", { class: "primary root", type: "submit" }, "Change"), h("button", { type: "button", onclick: closeDialog }, "Cancel")),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			await api(`/root/documents/${doc.id}`, { method: "PATCH", body: { status: sel.value } });
			closeDialog();
			flash(`${doc.number} is now ${sel.value} (root).`);
			done();
		});
	};
	openDialog(form);
}

// ---- credit memos ------------------------------------------------------------------------

const memoBadge = (m) =>
	m.status === "void" ? h("span", { class: "badge void" }, "void") : m.applied_to ? h("span", { class: "badge applied" }, "applied") : h("span", { class: "badge open" }, "open");

/**
 * New credit memo: an amount credited to a customer against their income.
 * It is posted straight away (Dr revenue / Cr "Customer credits to apply")
 * and then waits among the customer's billable items for an invoice.
 */
async function creditMemoDialog({ customerId = null, memo = null } = {}, done = () => {}) {
	const [customers, cats, settings] = await Promise.all([api("/customers"), api("/categories"), api("/settings")]);
	if (memo) customerId = memo.customer_id;
	// Archived customers are left out, except the one an edited memo is already for.
	const active = customers.data.filter((c) => !c.archived || String(c.id) === String(memo?.customer_id ?? ""));
	const byId = new Map(active.map((c) => [String(c.id), c]));
	const custSel = select("customer_id", customerId ?? "", [["", "Choose a customer…"], ...active.map((c) => [String(c.id), c.company ? `${c.name} (${c.company})` : c.name])], { required: true });
	const cur = select("currency", memo?.currency ?? byId.get(String(customerId ?? ""))?.currency ?? settings.default_currency ?? "CAD", CURRENCY_OPTIONS);
	custSel.onchange = () => {
		const c = byId.get(custSel.value);
		if (c?.currency) cur.value = c.currency;
	};
	const form = h(
		"form",
		{ method: "dialog" },
		h("h2", {}, memo ? `Edit credit memo ${memo.number}` : "New credit memo"),
		h(
			"p",
			{ class: "hint" },
			memo
				? "Saving posts the corrected credit memo and reverses the old entry (an entry in the books can't be changed). It keeps its number."
				: "Credits the customer against the income from them: it is posted now (debit revenue, credit Sales' clearing account “Customer credits to apply”) and then appears in their billable items, to take off an invoice.",
		),
		field("Customer", custSel),
		h(
			"div",
			{ class: "grid" },
			field("Date", input("memo_date", memo?.memo_date ?? todayStr(), { type: "date", required: true })),
			field("Currency", cur),
			field("Amount", input("amount", memo ? fmtDec(memo.amount_cents, 2) : "", { inputmode: "decimal", placeholder: "0.00", required: true })),
			field(
				"Category (revenue it comes off)",
				select("category_id", memo?.category_id ?? "", [["", "— default revenue account —"], ...cats.data.filter((c) => c.active || String(c.id) === String(memo?.category_id ?? "")).map((c) => [c.id, c.name])]),
			),
		),
		field("Description", textarea("description", memo?.description ?? "", { rows: 2, maxlength: 1000, placeholder: "e.g. Refund for the damaged tiles" })),
		h("div", { class: "actions" }, h("button", { class: "primary", type: "submit" }, memo ? "Save and repost" : "Create and post"), h("button", { type: "button", onclick: closeDialog }, "Cancel")),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			const o = formData(form);
			const fields = { customer_id: o.customer_id, memo_date: o.memo_date, currency: o.currency, amount: o.amount, category_id: o.category_id || null, description: o.description };
			const saved = memo ? await api(`/credit-memos/${memo.id}`, { method: "PUT", body: fields }) : await api("/credit-memos", { method: "POST", body: fields });
			closeDialog();
			flash(memo ? `Credit memo ${saved.number} saved.` : `Credit memo ${saved.number} posted.`);
			done(saved);
		});
	};
	openDialog(form);
}

const memoState = { status: "", q: "" };

/** Credit memos tab: every credit memo, open (not applied yet), applied or void. */
async function creditMemoList(qs = new URLSearchParams()) {
	if (qs.has("status") && ["", "open", "applied", "void"].includes(qs.get("status"))) memoState.status = qs.get("status");
	const tbody = h("tbody");
	const load = async () => {
		const { data } = await api(`/credit-memos?${new URLSearchParams({ status: memoState.status, q: memoState.q })}`);
		tbody.replaceChildren(
			...(data.length
				? data.map((m) =>
						h(
							"tr",
							rowLink(`#/credit-memos/${m.id}`),
							h("td", {}, m.number),
							h("td", {}, m.customer_name, m.customer_company ? h("div", { class: "muted" }, m.customer_company) : null),
							h("td", {}, m.memo_date),
							h("td", {}, m.description || h("span", { class: "muted" }, "—")),
							h("td", {}, memoBadge(m), m.applied_to ? h("div", { class: "muted" }, `on ${m.applied_to.number}`) : null),
							h("td", { class: "num" }, money(m.amount_cents, m.currency)),
						),
					)
				: [h("tr", {}, h("td", { colspan: 6, class: "muted" }, memoState.q || memoState.status ? "No matching credit memos." : "No credit memos yet."))]),
		);
	};
	const seg = h("div", { class: "seg" });
	for (const [v, label] of [["", "All"], ["open", "Open"], ["applied", "Applied"], ["void", "Void"]]) {
		const b = h("button", { class: memoState.status === v ? "on" : "" }, label);
		b.onclick = () => {
			memoState.status = v;
			for (const x of seg.children) x.classList.toggle("on", x === b);
			load().catch(fail);
		};
		seg.append(b);
	}
	let t;
	const search = input("q", memoState.q, { type: "search", placeholder: "Search number, customer or description" });
	search.oninput = () => {
		clearTimeout(t);
		t = setTimeout(() => ((memoState.q = search.value.trim()), load().catch(fail)), 250);
	};
	render(
		h("h1", {}, "Credit memos", h("span", { class: "spacer" }), h("button", { class: "primary", onclick: () => creditMemoDialog({}, (m) => go(`#/credit-memos/${m.id}`)) }, "+ New credit memo")),
		h("p", { class: "hint" }, "A credit memo takes an amount off the income from a customer and holds it in Sales' clearing account “Customer credits to apply” until you add it to one of their invoices with “+ Billable items”."),
		h("div", { class: "filters" }, seg, search),
		scroll(h("table", {}, h("thead", {}, h("tr", {}, ["Number", "Customer", "Date", "Description", "Status"].map((x) => h("th", {}, x)), h("th", { class: "right" }, "Amount"))), tbody)),
	);
	await load();
}

/** One credit memo: what it credits, where it was applied, and voiding it. */
async function creditMemoView(id) {
	const [m, settings] = await Promise.all([api(`/credit-memos/${id}`), api("/settings")]);
	const reload = () => creditMemoView(id).catch(fail);
	const act = (label, fn, attrs = {}) => h("button", { ...attrs, onclick: (e) => busy(e.currentTarget, fn) }, label);
	render(
		h("h1", {}, `Credit memo ${m.number}`, memoBadge(m)),
		h(
			"div",
			{ class: "actions" },
			m.status === "open" && !m.applied_to ? h("a", { class: "button primary", href: `#/invoices/new?customer=${m.customer_id}` }, "Apply on a new invoice") : null,
			m.status === "open" && !m.applied_to ? act("Edit", () => creditMemoDialog({ memo: m }, reload)) : null,
			m.status === "open" && !m.applied_to
				? act("Void", async () => {
						if (!confirm(`Void credit memo ${m.number}? Its entry is reversed, so the credit comes off the clearing account and back onto revenue.`)) return;
						await api(`/credit-memos/${m.id}/void`, { method: "POST", body: {} });
						flash(`Credit memo ${m.number} voided.`);
						reload();
					}, { class: "danger" })
				: null,
			h("span", { class: "spacer" }),
			settings.root ? h("span", { class: "rootmark", title: "Root mode is on" }, "Root") : null,
			settings.root
				? act("Delete", async () => {
						if (!confirm(`Root: delete credit memo ${m.number} from Sales? Nothing is reversed in the books. It can be put back from Ledger's root log.`)) return;
						await api(`/root/credit-memos/${m.id}`, { method: "DELETE" });
						flash(`Credit memo ${m.number} deleted (root).`);
						go("#/credit-memos");
					}, { class: "root" })
				: null,
		),
		h(
			"table",
			{},
			h("tbody", {}, [
				["Customer", h("a", { href: `#/customers/${m.customer_id}` }, m.customer_name)],
				["Date", m.memo_date],
				["Amount", money(m.amount_cents, m.currency)],
				["Comes off", m.category_name ? `revenue of category ${m.category_name}` : "the default revenue account"],
				["Description", m.description || "—"],
				["Applied on", m.applied_to ? h("a", { href: `#/invoices/${m.applied_to.id}` }, `Invoice ${m.applied_to.number}`, m.applied_to.status === "draft" ? " (draft)" : "") : m.status === "void" ? "—" : "Not yet: add it to one of the customer's invoices with “+ Billable items”."],
				m.journal_entry_id ? ["In the books", h("a", { href: `/journal/${m.journal_entry_id}`, target: "_top" }, `Journal entry #${m.journal_entry_id}`)] : null,
				m.void_entry_id ? ["Voided by", h("a", { href: `/journal/${m.void_entry_id}`, target: "_top" }, `Journal entry #${m.void_entry_id}`)] : null,
				["Created by", `${m.created_by} · ${when(m.created_at)}`],
				m.edited_at ? ["Last changed", `${m.edited_by} · ${when(m.edited_at)}`] : null,
				m.status === "open" && m.applied_to ? ["Editing", `Applied on invoice ${m.applied_to.number}, so it can't be changed. ${m.applied_to.status === "draft" ? "Take it off that draft (or delete the draft)" : "Void that invoice"} to edit it.`] : null,
				m.voided_at ? ["Voided", when(m.voided_at)] : null,
			]
				.filter(Boolean)
				.map(([k, v]) => h("tr", {}, h("td", { class: "muted" }, k), h("td", {}, v)))),
		),
	);
}

// ---- projects --------------------------------------------------------------------------

/** "$1,200.00 CAD + $300.00 USD" from per-currency totals; "—" when nothing. */
function totalsText(totals, field) {
	const parts = (totals ?? []).filter((t) => Number(t[field])).map((t) => money(t[field], t.currency));
	return parts.length ? parts.join(" + ") : "—";
}

/** New project (for a customer) or edit one. */
async function projectDialog(p, { customerId = null } = {}, done = () => {}) {
	const customers = p ? null : (await api("/customers")).data.filter((c) => !c.archived);
	const custSel = p ? null : select("customer_id", customerId ?? "", [["", "Choose a customer…"], ...customers.map((c) => [String(c.id), c.company ? `${c.name} (${c.company})` : c.name])], { required: true });
	const form = h(
		"form",
		{ method: "dialog" },
		h("h2", {}, p ? `Edit ${p.name}` : "New project"),
		custSel ? field("Customer", custSel) : h("p", { class: "muted" }, `For ${p.customer_name}`),
		field("Name", input("name", p?.name ?? "", { required: true, maxlength: 120, placeholder: "e.g. Kitchen renovation" })),
		field("Notes", textarea("notes", p?.notes ?? "", { rows: 3, maxlength: 5000 })),
		h("div", { class: "actions" }, h("button", { class: "primary", type: "submit" }, p ? "Save" : "Add project"), h("button", { type: "button", onclick: closeDialog }, "Cancel")),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			const o = formData(form);
			const saved = p ? await api(`/projects/${p.id}`, { method: "PUT", body: { name: o.name, notes: o.notes } }) : await api("/projects", { method: "POST", body: { customer_id: o.customer_id, name: o.name, notes: o.notes } });
			closeDialog();
			flash(p ? `${saved.name} saved.` : `Project ${saved.name} added.`);
			done(saved);
		});
	};
	openDialog(form);
}

const projectState = { status: "active", q: "" };

/** Projects tab: every customer's projects, with what's invoiced and still owed. */
async function projectList(qs = new URLSearchParams()) {
	if (qs.has("status") && ["", "active", "closed"].includes(qs.get("status"))) projectState.status = qs.get("status");
	const tbody = h("tbody");
	// Ledger's shared projects (Ledger 0.46.0): the projects that aren't there yet are moved when a person asks.
	const shared = h("div");
	const load = async () => {
		const { data, shared_projects, unlinked } = await api(`/projects?${new URLSearchParams({ status: projectState.status, q: projectState.q })}`);
		shared.replaceChildren(
			...(shared_projects
				? [
						h("p", { class: "muted" }, "Projects are shared with Ledger and its other modules (Ledger's Projects page): a change here or there shows in both."),
						unlinked > 0 &&
							h(
								"div",
								{ class: "actions" },
								h("span", { class: "muted" }, `${unlinked} ${unlinked === 1 ? "project is" : "projects are"} only in Sales.`),
								h(
									"button",
									{
										onclick: (e) =>
											busy(e.currentTarget, async () => {
												if (!confirm(`Move ${unlinked} ${unlinked === 1 ? "project" : "projects"} to Ledger's Projects?\n\nEach is added there for its customer (or matched to the one there with the same name), and from then on its name, notes and status are kept there, where every module sees them. Its invoices, quotes and costs stay in Sales.`)) return;
												const r = await api("/projects/to-ledger", { method: "POST", body: {} });
												flash(r.failed.length ? `${r.moved} moved; not moved: ${r.failed.join("; ")}` : `${r.moved} moved to Ledger's Projects.`);
												await load();
											}),
									},
									"Move them to Ledger's Projects",
								),
							),
					].filter(Boolean)
				: []),
		);
		tbody.replaceChildren(
			...(data.length
				? data.map((p) =>
						h(
							"tr",
							rowLink(`#/projects/${p.id}`),
							h("td", {}, p.name),
							h("td", {}, p.customer_name),
							h("td", {}, h("span", { class: `badge ${p.status === "active" ? "open" : "void"}` }, p.status)),
							h("td", { class: "num" }, totalsText(p.totals, "quoted_cents")),
							h("td", { class: "num" }, totalsText(p.totals, "invoiced_cents")),
							h("td", { class: "num" }, totalsText(p.totals, "paid_cents")),
							h("td", { class: "num" }, totalsText(p.totals, "outstanding_cents")),
						),
					)
				: [h("tr", {}, h("td", { colspan: 7, class: "muted" }, projectState.q ? "No matching projects." : "No projects yet. Add one here or from a customer's page."))]),
		);
	};
	const seg = h("div", { class: "seg" });
	for (const [v, label] of [["active", "Active"], ["closed", "Closed"], ["", "All"]]) {
		const b = h("button", { class: projectState.status === v ? "on" : "" }, label);
		b.onclick = () => {
			projectState.status = v;
			for (const x of seg.children) x.classList.toggle("on", x === b);
			load().catch(fail);
		};
		seg.append(b);
	}
	let t;
	const search = input("q", projectState.q, { type: "search", placeholder: "Search project or customer" });
	search.oninput = () => {
		clearTimeout(t);
		t = setTimeout(() => ((projectState.q = search.value.trim()), load().catch(fail)), 250);
	};
	render(
		h("h1", {}, "Projects", h("span", { class: "spacer" }), h("button", { class: "primary", onclick: () => projectDialog(null, {}, (p) => go(`#/projects/${p.id}`)) }, "+ New project")),
		h("div", { class: "filters" }, seg, search),
		scroll(
			h(
				"table",
				{},
				h("thead", {}, h("tr", {}, ["Project", "Customer", "Status"].map((x) => h("th", {}, x)), ["Quoted", "Invoiced", "Paid", "Outstanding"].map((x) => h("th", { class: "right" }, x)))),
				tbody,
			),
		),
	);
	await load();
}

/** One project: its totals, invoices, quotes and estimates, and the customer's unbilled costs to assign to it. */
async function projectView(id) {
	const [p, settings] = await Promise.all([api(`/projects/${id}`), api("/settings")]);
	const reload = () => projectView(id).catch(fail);
	const active = p.status === "active";
	const act = (label, fn, attrs = {}) => h("button", { ...attrs, onclick: (e) => busy(e.currentTarget, fn) }, label);
	const newDoc = (plural, label) => h("a", { class: `button${plural === "invoices" ? " primary" : ""}`, href: `#/${plural}/new?${new URLSearchParams({ customer: p.customer_id, project: p.id })}` }, label);
	const actions = [
		active ? newDoc("invoices", "+ Invoice") : null,
		active ? newDoc("quotes", "+ Quote") : null,
		active ? newDoc("estimates", "+ Estimate") : null,
		act("Edit", () => projectDialog(p, {}, reload)),
		act(active ? "Close project" : "Reopen", async () => {
			await api(`/projects/${p.id}`, { method: "PUT", body: { status: active ? "closed" : "active" } });
			flash(active ? `${p.name} closed.` : `${p.name} reopened.`);
			reload();
		}),
		h("span", { class: "spacer" }),
		p.document_count === 0
			? act("Delete", async () => {
					if (!confirm(`Delete project ${p.name}?`)) return;
					await api(`/projects/${p.id}`, { method: "DELETE" });
					flash(`Project ${p.name} deleted.`);
					go("#/projects");
				}, { class: "danger" })
			: null,
		settings.root ? h("span", { class: "rootmark", title: "Root mode is on" }, "Root") : null,
		settings.root
			? act("Delete", async () => {
					if (!confirm(`Root: delete project ${p.name}? Its ${p.document_count} invoices, quotes and estimates stay, without a project. It can be put back from Ledger's root log.`)) return;
					await api(`/root/projects/${p.id}`, { method: "DELETE" });
					flash(`Project ${p.name} deleted (root).`);
					go("#/projects");
				}, { class: "root" })
			: null,
	];

	// Unbilled costs: this project's, and unassigned ones that can be added to it.
	const boxes = p.costs.map((it) => h("input", { type: "checkbox", "aria-label": `Select ${it.description || it.date}` }));
	const chosen = (assigned) => p.costs.filter((it, i) => boxes[i].checked && (it.project_id !== null) === assigned).map((it) => it.line_id);
	const assign = (assigned) =>
		act(assigned ? "Add to this project" : "Take off this project", async () => {
			const ids = chosen(!assigned);
			if (!ids.length) throw new Error(assigned ? "Tick costs that aren't on a project yet." : "Tick costs that are on this project.");
			await api(`/projects/${p.id}/costs`, { method: "PUT", body: { line_ids: ids, assigned } });
			flash(assigned ? `${ids.length} cost${ids.length === 1 ? "" : "s"} added to ${p.name}.` : `${ids.length} cost${ids.length === 1 ? "" : "s"} taken off ${p.name}.`);
			reload();
		});

	render(
		h("h1", {}, p.name, h("span", { class: `badge ${active ? "open" : "void"}` }, p.status)),
		h("p", {}, "For ", h("a", { href: `#/customers/${p.customer_id}` }, p.customer_name), p.customer_company ? h("span", { class: "muted" }, ` (${p.customer_company})`) : null),
		h("div", { class: "actions" }, actions),
		p.notes ? h("div", { class: "box" }, p.notes) : null,
		h(
			"div",
			{ class: "cards", style: "margin-top:0.75rem" },
			[["Quoted", "quoted_cents"], ["Invoiced", "invoiced_cents"], ["Paid", "paid_cents"], ["Outstanding", "outstanding_cents"]].map(([label, f]) =>
				h("div", { class: "card" }, h("div", { class: "label" }, label), h("div", { class: "value" }, totalsText(p.totals, f))),
			),
		),
		h("h2", {}, "Invoices, quotes and estimates"),
		p.documents.length
			? table(
					["Date", "Type", "Number", "Status", ["Amount", "right"]],
					p.documents.map((d) =>
						h("tr", rowLink(docHref(d)), h("td", {}, d.issue_date), h("td", {}, KINDS[d.kind].label), h("td", {}, d.number), h("td", {}, badge(d)), h("td", { class: "num" }, money(d.total_cents, d.currency))),
					),
				)
			: h("p", { class: "muted" }, active ? "Nothing yet. Start an invoice, quote or estimate above." : "Nothing on this project."),
		h("h2", {}, "Billable costs"),
		...p.problems.map((x) => h("p", { style: "color:var(--warn)" }, x)),
		p.costs.length
			? [
					h("p", { class: "hint" }, `Unbilled costs tagged with ${p.customer_name} in Ledger: this project's, and ones not on a project yet. A project's costs are ticked first when you bill them on its invoice.`),
					scroll(
						table(
							["", "Date", "Cost", "Project", ["Amount", "right"]],
							p.costs.map((it, i) =>
								h(
									"tr",
									{},
									h("td", {}, boxes[i]),
									h("td", {}, it.date),
									h("td", {}, it.description || "(no description)", h("div", { class: "muted" }, `${it.account_code} ${it.account_name}`)),
									h("td", {}, it.project_id ? p.name : h("span", { class: "muted" }, "—")),
									h("td", { class: "num" }, money(it.amount_cents, it.currency)),
								),
							),
						),
					),
					h("div", { class: "actions" }, active ? assign(true) : null, assign(false)),
				]
			: h("p", { class: "muted" }, `No unbilled costs for ${p.customer_name}. Post a cost to Sales' clearing account "Billable costs to recharge" in Ledger and tag it with the customer.`),
	);
}

// ---- document view -----------------------------------------------------------------

async function docView(kind, id) {
	const K = KINDS[kind];
	const isInvoice = kind === "invoice";
	const [doc, settings] = await Promise.all([api(`/${K.plural}/${id}`), api("/settings")]);
	const path = `/${K.plural}/${id}`;
	const reload = () => docView(kind, id).catch(fail);
	const act = (label, fn, attrs = {}) => h("button", { ...attrs, onclick: (e) => busy(e.currentTarget, fn) }, label);
	const post = async (action, msg) => {
		await api(`${path}/${action}`, { method: "POST", body: {} });
		flash(msg);
		reload();
	};

	const actions = [];
	const editable = isInvoice ? doc.status === "draft" : ["draft", "sent"].includes(doc.status);
	if (editable) actions.push(h("a", { class: "button", href: `#${path}/edit` }, "Edit"));
	if (isInvoice) {
		if (doc.status === "draft") actions.push(act("Issue", () => post("issue", `Invoice ${doc.number} issued.`), { class: "primary" }));
		if (doc.status !== "void") actions.push(act(doc.status === "draft" ? "Issue & email" : doc.sent_at ? "Email again" : "Email", () => sendDialog(doc, settings, reload), { class: doc.status === "draft" ? "" : "primary" }));
	} else {
		if (["draft", "sent", "accepted"].includes(doc.status)) actions.push(act(doc.sent_at ? "Email again" : "Email", () => sendDialog(doc, settings, reload), { class: "primary" }));
		if (doc.status === "draft") actions.push(act("Mark as sent", () => post("mark-sent", `${K.label} ${doc.number} marked as sent.`)));
		if (["draft", "sent"].includes(doc.status)) {
			actions.push(act("Accepted", () => post("accept", `${K.label} ${doc.number} accepted.`)));
			actions.push(act("Declined", () => post("decline", `${K.label} ${doc.number} declined.`)));
		}
		if (["accepted", "declined"].includes(doc.status)) actions.push(act("Reopen", () => post("reopen", `${K.label} ${doc.number} reopened.`)));
		if (["draft", "sent", "accepted"].includes(doc.status)) {
			actions.push(
				act("Convert to invoice", async () => {
					const inv = await api(`${path}/convert`, { method: "POST", body: {} });
					go(`#/invoices/${inv.id}`);
					flash(`Draft invoice ${inv.number} created from ${doc.number}.`);
				}, { class: doc.status === "accepted" ? "primary" : "" }),
			);
		}
	}
	actions.push(act("Download PDF", async () => {
		const f = await api(`${path}/pdf`);
		saveBase64(f.filename, f.content_type, f.content_base64);
	}));
	for (const c of doc.entry_changes ?? []) {
		flash(
			c.differs
				? `${c.what} was changed in Ledger's journal: the entry now totals ${money(c.now_cents, doc.currency)}, but Sales posted ${money(c.posted_cents, doc.currency)}. Sales' record hasn't changed; check which is right.`
				: `${c.what} was edited in Ledger's journal (same total as Sales posted).`,
			c.differs ? "error" : "ok",
		);
	}
	if (doc.pdf_url) actions.push(h("a", { class: "button", href: doc.pdf_url, target: "_blank", rel: "noopener", title: "The PDF as last issued or emailed, in Ledger's Documents" }, "Filed PDF"));
	if (isInvoice && doc.status === "open") actions.push(act("Record payment", () => paymentDialog(doc, reload)));
	actions.push(h("span", { class: "spacer" }));
	actions.push(act("Duplicate", async () => {
		const copy = await api(`${path}/duplicate`, { method: "POST" });
		go(`#/${K.plural}/${copy.id}/edit`);
		flash(`${K.label} ${copy.number} created from ${doc.number}.`);
	}));
	if (isInvoice && doc.status === "open") {
		actions.push(act("Void", async () => {
			if (!confirm(`Void invoice ${doc.number}?${doc.journal_entry_id ? " Its entry in the books will be reversed." : ""}`)) return;
			await post("void", `Invoice ${doc.number} voided.`);
		}, { class: "danger" }));
	}
	if ((isInvoice && doc.status === "draft") || (!isInvoice && doc.status !== "converted")) {
		actions.push(act("Delete", async () => {
			if (!confirm(`Delete ${K.label.toLowerCase()} ${doc.number}?`)) return;
			await api(path, { method: "DELETE" });
			flash(`${K.label} ${doc.number} deleted.`);
			go(`#/${K.plural}`);
		}, { class: "danger" }));
	}

	if (settings.root) {
		const statuses = isInvoice ? ["draft", "open", "paid", "void"] : ["draft", "sent", "accepted", "declined", "converted"];
		actions.push(
			h("span", { class: "rootmark", title: "Root mode is on: these skip Sales' usual rules" }, "Root"),
			act("Change status", () => rootStatusDialog(doc, statuses, path, reload), { class: "root" }),
			act("Delete", async () => {
				if (!confirm(`Root: delete ${K.label.toLowerCase()} ${doc.number} with its lines, payments and email log? No journal entries are reversed. It can be put back from Ledger's root log.`)) return;
				await api(`/root/documents/${doc.id}`, { method: "DELETE" });
				flash(`${K.label} ${doc.number} deleted (root).`);
				go(`#/${K.plural}`);
			}, { class: "root" }),
		);
	}

	const c = doc.customer;
	const ledgerLink = (entryId, label) => h("a", { href: `/journal/${entryId}`, target: "_top" }, label);
	const showTax = doc.lines.some((l) => l.taxes.length);
	const showCat = doc.lines.some((l) => l.category_name);
	const totalRows = [h("tr", {}, h("td", {}, "Subtotal"), h("td", { class: "num" }, money(doc.subtotal_cents)))];
	for (const t of doc.taxes) totalRows.push(h("tr", {}, h("td", {}, `${t.name} ${pct(t.rate)}`), h("td", { class: "num" }, money(t.tax_cents))));
	totalRows.push(h("tr", { class: "total" }, h("td", {}, "Total"), h("td", { class: "num" }, money(doc.total_cents, doc.currency))));
	if (isInvoice && Number(doc.paid_cents)) totalRows.push(h("tr", {}, h("td", {}, "Paid"), h("td", { class: "num" }, "-" + money(doc.paid_cents))));
	if (isInvoice && doc.status !== "void") totalRows.push(h("tr", { class: "total" }, h("td", {}, "Balance due"), h("td", { class: "num" }, money(doc.balance_cents, doc.currency))));

	const details = [
		[K.date, doc.issue_date],
		[K.due, doc.due_date],
		["Currency", doc.currency],
		doc.po_number ? ["PO number", doc.po_number] : null,
		doc.project ? ["Project", h("a", { href: `#/projects/${doc.project.id}` }, doc.project.name)] : null,
		doc.source ? ["Created from", h("a", { href: docHref(doc.source) }, `${KINDS[doc.source.kind].label} ${doc.source.number}`)] : null,
		doc.converted ? ["Invoiced as", h("a", { href: docHref(doc.converted) }, `Invoice ${doc.converted.number}`)] : null,
		doc.sent_at ? ["Last emailed", when(doc.sent_at)] : null,
		doc.decided_at && !isInvoice ? ["Decided", when(doc.decided_at)] : null,
		doc.journal_entry_id ? ["In the books", ledgerLink(doc.journal_entry_id, `Journal entry #${doc.journal_entry_id}`)] : null,
		doc.paid_by_tag ? ["Paid", "Tagged paid on its journal entry in Ledger. No payment is recorded in Sales; take the tag off there to open it again."] : null,
		doc.void_entry_id ? ["Voided by", ledgerLink(doc.void_entry_id, `Journal entry #${doc.void_entry_id}`)] : null,
		["Created by", doc.created_by],
	].filter(Boolean);

	render(
		h("h1", {}, `${K.label} ${doc.number}`, badge(doc)),
		h("div", { class: "actions" }, actions),
		h(
			"div",
			{ class: "two" },
			h(
				"div",
				{},
				h("h2", {}, isInvoice ? "Bill to" : "Prepared for"),
				h("div", {}, h("a", { href: `#/customers/${c.id}` }, h("strong", {}, c.name))),
				c.company ? h("div", {}, c.company) : null,
				c.address ? h("div", { class: "box muted" }, c.address) : null,
				c.email ? h("div", { class: "muted" }, c.email) : h("div", { class: "muted" }, "No email address on file."),
			),
			h("div", {}, h("h2", {}, "Details"), h("table", {}, h("tbody", {}, details.map(([k, v]) => h("tr", {}, h("td", { class: "muted" }, k), h("td", {}, v)))))),
		),
		h("h2", {}, "Lines"),
		table(
			[showCat ? "Category" : null, "Description", ["Qty", "right"], ["Unit price", "right"], showTax ? ["Taxes", "right"] : null, ["Amount", "right"]].filter(Boolean),
			doc.lines.map((l) =>
				h(
					"tr",
					{},
					showCat ? h("td", { class: "muted" }, l.category_name ?? "—") : null,
					h("td", { class: "box" }, l.description),
					h("td", { class: "num" }, l.quantity_text),
					h("td", { class: "num" }, money(l.unit_price_cents)),
					showTax ? h("td", { class: "num" }, l.taxes.map((t) => t.name).join(" + ") || "—") : null,
					h("td", { class: "num" }, money(l.amount_cents)),
				),
			),
		),
		h("table", { class: "totals", style: "margin-top:0.75rem" }, h("tbody", {}, totalRows)),
		doc.notes ? [h("h2", {}, "Notes"), h("p", { class: "box" }, doc.notes)] : null,
		doc.payments.length
			? [
					h("h2", {}, "Payments"),
					table(
						["Date", "Method", "Reference", "Books", ["Amount", "right"], ""],
						doc.payments.map((p) =>
							h(
								"tr",
								{},
								h("td", {}, p.payment_date),
								h("td", {}, p.method),
								h("td", {}, p.reference),
								h("td", {}, p.journal_entry_id ? ledgerLink(p.journal_entry_id, `#${p.journal_entry_id}`) : h("span", { class: "muted" }, "not posted")),
								h("td", { class: "num" }, money(p.amount_cents, doc.currency)),
								h(
									"td",
									{ class: "right" },
									doc.status !== "void"
										? act("Remove", async () => {
												if (!confirm(`Remove the payment of ${money(p.amount_cents, doc.currency)}?${p.journal_entry_id ? " Its entry in the books will be reversed." : ""}`)) return;
												await api(`${path}/payments/${p.id}`, { method: "DELETE" });
												flash("Payment removed.");
												reload();
											}, { class: "link" })
										: null,
									settings.root
										? act("Delete (root)", async () => {
												if (!confirm(`Root: delete this payment of ${money(p.amount_cents, doc.currency)} without reversing anything in the books?`)) return;
												await api(`/root/payments/${p.id}`, { method: "DELETE" });
												flash("Payment deleted (root).");
												reload();
											}, { class: "link root" })
										: null,
								),
							),
						),
					),
				]
			: null,
		doc.emails.length
			? [
					h("h2", {}, "Email history"),
					table(
						["When", "To", "Subject", "Result"],
						doc.emails.map((m) =>
							h("tr", {}, h("td", {}, when(m.sent_at)), h("td", {}, m.recipients), h("td", {}, m.subject), h("td", { style: `color:var(${m.ok ? "--ok" : "--danger"})` }, m.ok ? `Sent by ${m.sent_by}` : m.error)),
						),
					),
				]
			: null,
	);
}

async function sendDialog(doc, settings, done) {
	const K = KINDS[doc.kind];
	if (!settings.email_ready) {
		flash(settings.email.problem, "error");
		return;
	}
	const d = await api(`/${K.plural}/${doc.id}/email`);
	const draftInvoice = doc.kind === "invoice" && doc.status === "draft";
	const form = h(
		"form",
		{ method: "dialog" },
		h("h2", {}, draftInvoice ? `Issue and email ${doc.number}` : `Email ${K.label.toLowerCase()} ${doc.number}`),
		field("To", input("to", d.to, { required: true, placeholder: "name@example.com" })),
		field("Cc", input("cc", d.cc)),
		field("Subject", input("subject", d.subject, { required: true, maxlength: 300 })),
		field("Message", textarea("message", d.message, { rows: 8 })),
		h(
			"p",
			{ class: "hint" },
			`The ${K.label.toLowerCase()} PDF is attached. Sent from ${settings.email.from}${settings.bcc_self ? ", with a copy to you" : ""}.`,
			draftInvoice ? " Sending issues the draft first." : doc.status === "draft" ? " It will be marked as sent." : "",
		),
		h("div", { class: "actions" }, h("button", { class: "primary", type: "submit" }, "Send"), h("button", { type: "button", onclick: closeDialog }, "Cancel")),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			const r = await api(`/${K.plural}/${doc.id}/send`, { method: "POST", body: formData(form) });
			closeDialog();
			flash(`${K.label} ${r.number} sent to ${form.to.value}.`);
			done();
		});
	};
	openDialog(form);
}

function paymentDialog(doc, done) {
	const form = h(
		"form",
		{ method: "dialog" },
		h("h2", {}, `Record a payment on ${doc.number}`),
		h(
			"div",
			{ class: "grid" },
			field("Date", input("payment_date", todayStr(), { type: "date", required: true })),
			field(`Amount (${doc.currency})`, input("amount", fmtDec(doc.balance_cents, 2), { inputmode: "decimal", required: true })),
			field("Method", input("method", "", { list: "methods", placeholder: "e.g. e-Transfer", maxlength: 50 })),
			field("Reference", input("reference", "", { maxlength: 100 })),
		),
		h("datalist", { id: "methods" }, ["e-Transfer", "Cheque", "Cash", "Credit card", "Wire", "ACH", "PayPal"].map((m) => h("option", { value: m }))),
		h("p", { class: "hint" }, `Balance due: ${money(doc.balance_cents, doc.currency)}.`, doc.journal_entry_id ? " This posts the payment to the books (bank / receivable)." : ""),
		h("div", { class: "actions" }, h("button", { class: "primary", type: "submit" }, "Record payment"), h("button", { type: "button", onclick: closeDialog }, "Cancel")),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			const r = await api(`/invoices/${doc.id}/payments`, { method: "POST", body: formData(form) });
			closeDialog();
			flash(r.status === "paid" ? `Invoice ${r.number} is paid in full.` : "Payment recorded.");
			done();
		});
	};
	openDialog(form);
}

// ---- customers -------------------------------------------------------------------------------

const outstandingText = (list) => (list?.length ? list.map((o) => money(o.cents, o.currency)).join(", ") : "—");
/** What the customer owes by Ledger's own count (their own account per currency, Ledger ≥ 0.31.0); "" when there is none. */
const ledgerOwedText = (list) => (list?.length ? list.map((o) => `${money(o.cents, o.currency)} (account ${o.account_code})`).join(", ") : "");

async function customerList() {
	const tbody = h("tbody");
	let showArchived = false;
	let q = "";
	const load = async () => {
		const { data } = await api(`/customers?${new URLSearchParams({ q, archived: showArchived ? "1" : "" })}`);
		tbody.replaceChildren(
			...(data.length
				? data.map((c) =>
						h(
							"tr",
							rowLink(`#/customers/${c.id}`),
							h("td", {}, c.name, c.archived ? h("span", { class: "muted" }, " (archived)") : null),
							h("td", {}, c.company),
							h("td", {}, c.email),
							h("td", {}, c.phone),
							h("td", { class: "num" }, String(c.invoice_count)),
							h("td", { class: "num" }, outstandingText(c.outstanding)),
						),
					)
				: [h("tr", {}, h("td", { colspan: 6, class: "muted" }, q ? "No matching customers." : "No customers yet."))]),
		);
	};
	let t;
	const search = input("q", "", { type: "search", placeholder: "Search name, company, email" });
	search.oninput = () => {
		clearTimeout(t);
		t = setTimeout(() => ((q = search.value.trim()), load().catch(fail)), 250);
	};
	const arch = h("input", { type: "checkbox", onchange: (e) => ((showArchived = e.target.checked), load().catch(fail)) });
	render(
		h("h1", {}, "Customers", h("span", { class: "spacer" }), h("a", { class: "button primary", href: "#/customers/new" }, "+ New customer")),
		h("div", { class: "filters" }, search, h("label", { class: "check" }, arch, h("span", {}, "Show archived"))),
		scroll(h("table", {}, h("thead", {}, h("tr", {}, ["Name", "Company", "Email", "Phone"].map((x) => h("th", {}, x)), h("th", { class: "right" }, "Invoices"), h("th", { class: "right" }, "Outstanding"))), tbody)),
	);
	await load();
	const move = await api("/customers/move").catch(() => ({ pending: 0 }));
	if (move.pending > 0) {
		view().querySelector("h1").after(
			h(
				"div",
				{ class: "card", style: "margin-bottom:0.75rem" },
				h("strong", {}, `${move.pending} customer${move.pending === 1 ? " is" : "s are"} kept only in Sales`),
				h("div", { class: "muted" }, "Ledger now keeps customers and vendors in one list (Entities in the sidebar) that every module shares. Move them across so they're the same everywhere."),
				h("div", { class: "actions" }, h("a", { class: "button primary", href: "#/customers/move" }, "Review the move")),
			),
		);
	}
	// Customer lists from Ledger's migration, waiting for someone to choose who to add.
	const { data: lists } = await api("/imports").catch(() => ({ data: [] }));
	const open = lists.filter((f) => f.status === "new" || f.status === "accepted");
	if (open.length) {
		view().querySelector("h1").after(
			...open.map((f) =>
				h(
					"div",
					{ class: "card", style: "margin-bottom:0.75rem" },
					h("strong", {}, `Customer list from ${f.source || f.filename}`),
					f.rows ? ` · ${f.rows} row${f.rows === 1 ? "" : "s"}` : "",
					h("div", { class: "muted" }, `Sent by Ledger's migration ${when(f.created_at)}. Nothing is added until you choose who to add.`),
					h("div", { class: "actions" }, h("a", { class: "button primary", href: `#/customers/import/${f.id}` }, "Review")),
				),
			),
		);
	}
}

/** Moving Sales' own customers into Ledger's shared list: what happens to each, then Move. */
async function moveView() {
	const [plan, settings] = await Promise.all([api("/customers/move"), api("/settings")]);
	const canEdit = settings.role !== "viewer";
	if (plan.pending === 0) {
		return render(h("h1", {}, "Customers are in Ledger's list"), h("p", { class: "muted" }, "Every Sales customer is in Ledger's shared list of customers and vendors."));
	}
	const links = plan.data.filter((r) => r.action === "link").length;
	const what = (r) =>
		r.action === "create"
			? `added to the list${r.archived ? " (inactive, as it's archived)" : ""}`
			: `joins ${r.entity.name}${r.entity.is_customer ? "" : r.entity.is_vendor ? " (a vendor; becomes a customer too)" : ""}`;
	render(
		h("h1", {}, "Move customers into Ledger's list"),
		h(
			"p",
			{ class: "muted" },
			"Ledger keeps customers and vendors in one list that Ledger and every module share (Entities in the sidebar). Each customer below goes there: one with the same name as an entry already in the list joins it, the others are added. Their name, email, phone, address and notes then live in that list; company, Cc addresses, tax number, currency, payment terms and taxes stay in Sales. Invoices, quotes, estimates and payments don't change.",
		),
		canEdit
			? h(
					"div",
					{ class: "actions" },
					h(
						"button",
						{
							class: "primary",
							onclick: (e) =>
								busy(e.currentTarget, async () => {
									const r = await api("/customers/move", { method: "POST", body: {} });
									const done = r.linked + r.created;
									flash(`${done} customer${done === 1 ? "" : "s"} moved${r.failed.length ? `; ${r.failed.length} couldn't be (${r.failed.map((f) => `${f.name}: ${f.error}`).join("; ")})` : ""}.`, r.failed.length ? "error" : "ok");
									go("#/customers");
								}),
						},
						`Move ${plan.pending} customer${plan.pending === 1 ? "" : "s"}`,
					),
					h("span", { class: "muted" }, `${links} join${links === 1 ? "s" : ""} an existing entry, ${plan.pending - links} new`),
				)
			: h("p", { class: "muted" }, "An admin or bookkeeper can approve the move."),
		scroll(
			h(
				"table",
				{},
				h("thead", {}, h("tr", {}, ["Customer", "Email", "Phone", "What happens"].map((x) => h("th", {}, x)))),
				h(
					"tbody",
					{},
					plan.data.map((r) => h("tr", {}, h("td", {}, r.name, r.archived ? h("span", { class: "muted" }, " (archived)") : null), h("td", {}, r.email), h("td", {}, r.phone), h("td", {}, what(r)))),
				),
			),
		),
	);
}

/** One customer list from Ledger's migration: tick who to add, then Add, or Don't import. */
async function importView(id) {
	const [f, settings] = await Promise.all([api(`/imports/${id}`), api("/settings")]);
	const canEdit = settings.role !== "viewer";
	const isOpen = f.status === "new" || f.status === "accepted";
	const boxes = new Map();
	const count = h("span", { class: "muted" });
	const update = () => {
		const n = [...boxes.values()].filter((b) => b.checked).length;
		count.textContent = `${n} of ${boxes.size} new selected`;
	};
	const why = { exists: "already a customer", repeat: "listed twice" };
	const rows = f.people.map((p) => {
		const box = h("input", { type: "checkbox", checked: p.action === "add" && isOpen, disabled: p.action !== "add" || !isOpen || !canEdit, "aria-label": `Add ${p.name}`, onchange: update });
		if (p.action === "add") boxes.set(p.row, box);
		return h(
			"tr",
			{ class: p.action === "add" ? "" : "muted" },
			h("td", {}, box),
			h("td", {}, p.name, p.note ? h("div", { class: "hint" }, p.note) : null),
			h("td", {}, p.email),
			h("td", {}, p.phone),
			h("td", {}, p.action === "add" ? "new" : p.customer ? h("a", { href: `#/customers/${p.customer.id}` }, why[p.action]) : why[p.action]),
		);
	});
	const all = h("input", {
		type: "checkbox",
		checked: isOpen,
		disabled: !isOpen || !canEdit,
		"aria-label": "Select all new customers",
		onchange: (e) => {
			for (const b of boxes.values()) b.checked = e.target.checked;
			update();
		},
	});
	const actions =
		isOpen && canEdit
			? h(
					"div",
					{ class: "actions" },
					h(
						"button",
						{
							class: "primary",
							onclick: (e) =>
								busy(e.currentTarget, async () => {
									const chosen = [...boxes].filter(([, b]) => b.checked).map(([row]) => row);
									if (!chosen.length) throw new Error("Tick at least one customer, or choose Don't import.");
									const r = await api(`/imports/${id}/apply`, { method: "POST", body: { rows: chosen } });
									flash(`${r.added} customer${r.added === 1 ? "" : "s"} added.`);
									go("#/customers");
								}),
						},
						"Add selected customers",
					),
					h(
						"button",
						{
							class: "danger",
							onclick: (e) =>
								busy(e.currentTarget, async () => {
									if (!confirm("Don't import anyone from this list?")) return;
									await api(`/imports/${id}/reject`, { method: "POST", body: {} });
									flash("The list wasn't imported.");
									go("#/customers");
								}),
						},
						"Don't import",
					),
					count,
				)
			: h("p", { class: "muted" }, isOpen ? "Only admins and bookkeepers can add customers." : f.result || `This list was ${f.status}.`);
	render(
		h("h1", {}, `Customer list from ${f.source || f.filename}`),
		h(
			"p",
			{ class: "muted" },
			`${f.filename} · sent by Ledger's migration ${when(f.created_at)}. People already in Sales (same name or email) aren't added again. New customers get the default currency and terms; add addresses and taxes afterwards.`,
		),
		actions,
		f.people.length
			? scroll(h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, all), ["Name", "Email", "Phone", ""].map((x) => h("th", {}, x)))), h("tbody", {}, rows)))
			: h("p", { class: "muted" }, "This list has no names in it."),
	);
	update();
}

async function customerForm(idOrNull) {
	const [settings, taxes, c] = await Promise.all([api("/settings"), api("/taxes"), idOrNull ? api(`/customers/${idOrNull}`) : null]);
	const cust = c ?? { currency: settings.default_currency, tax_ids: null };
	const customTaxes = h("input", { type: "checkbox", checked: cust.tax_ids !== null });
	const picker = taxPicker(taxes.data, cust.tax_ids ?? settings.default_tax_ids);
	const pickerWrap = h("div", { class: "wide", hidden: cust.tax_ids === null }, picker.el, h("p", { class: "hint" }, "Choose none for a tax-exempt or foreign customer."));
	customTaxes.onchange = () => (pickerWrap.hidden = !customTaxes.checked);
	const form = h(
		"form",
		{ autocomplete: "off" },
		h(
			"div",
			{ class: "grid" },
			field("Name", input("name", cust.name, { required: true, maxlength: 200 })),
			field("Company", input("company", cust.company, { maxlength: 200 })),
			field("Email (documents go here)", input("email", cust.email, { type: "email", maxlength: 254 })),
			field("Cc emails", input("cc_emails", cust.cc_emails, { placeholder: "comma-separated", maxlength: 1000 })),
			field("Phone", input("phone", cust.phone, { maxlength: 50 })),
			field("Tax number", input("tax_id", cust.tax_id, { maxlength: 50 })),
			field("Currency", select("currency", cust.currency, CURRENCY_OPTIONS)),
			field("Payment terms (days)", input("terms_days", cust.terms_days ?? "", { type: "number", min: 0, max: 365, placeholder: `default (${settings.default_terms_days})` })),
			h("label", { class: "check wide" }, customTaxes, h("span", {}, "Use different taxes for this customer")),
			pickerWrap,
			field("Billing address", textarea("address", cust.address, { rows: 4, maxlength: 1000 }), "wide"),
			field("Private notes", textarea("notes", cust.notes, { rows: 3, maxlength: 5000 }), "wide"),
			c ? h("label", { class: "check wide" }, h("input", { type: "checkbox", name: "archived", checked: c.archived }), h("span", {}, "Archived (hidden from lists and new documents)")) : null,
		),
		!c || c.entity_id != null ? h("p", { class: "hint" }, "Name, email, phone, address and notes are shared with Ledger's list of customers and vendors (Entities), so they're the same in every module.") : null,
		h(
			"div",
			{ class: "actions" },
			h("button", { class: "primary", type: "submit" }, c ? "Save" : "Add customer"),
			h("a", { class: "button", href: c ? `#/customers/${c.id}` : "#/customers" }, "Cancel"),
			h("span", { class: "spacer" }),
			c && c.documents.length === 0
				? h("button", {
						type: "button",
						class: "danger",
						onclick: (e) =>
							busy(e.currentTarget, async () => {
								if (!confirm(`Delete customer ${c.name}?`)) return;
								await api(`/customers/${c.id}`, { method: "DELETE" });
								flash(`Deleted ${c.name}.`);
								go("#/customers");
							}),
					}, "Delete")
				: null,
		),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			const body = { ...formData(form), tax_ids: customTaxes.checked ? picker.get() : null };
			const saved = c ? await api(`/customers/${c.id}`, { method: "PUT", body }) : await api("/customers", { method: "POST", body });
			flash(c ? "Customer saved." : `Added ${saved.name}.`);
			go(`#/customers/${saved.id}`);
		});
	};
	render(h("h1", {}, c ? `Edit ${c.name}` : "New customer"), form);
}

async function customerView(id) {
	const [c, taxes, settings, projectList_] = await Promise.all([api(`/customers/${id}`), api("/taxes"), api("/settings"), api(`/projects?customer_id=${id}`)]);
	const projects = projectList_.data;
	const reload = () => customerView(id).catch(fail);
	const taxNames = c.tax_ids === null ? "default" : c.tax_ids.map((t) => taxes.data.find((x) => String(x.id) === String(t))?.name ?? "?").join(" + ") || "none (exempt)";
	const info = [
		["Company", c.company],
		["Email", c.email],
		["Cc", c.cc_emails],
		["Phone", c.phone],
		["Tax number", c.tax_id],
		["Currency", c.currency],
		["Terms", c.terms_days !== null ? `${c.terms_days} days` : "default"],
		["Taxes", taxNames],
		["Outstanding", outstandingText(c.outstanding)],
		["Owed in the books", ledgerOwedText(c.ledger_owed)],
	].filter(([, v]) => v);
	const openInvoices = c.documents
		.filter((d) => d.kind === "invoice" && d.status === "open" && !d.paid_by_tag)
		.map((d) => ({ ...d, balance_cents: BigInt(d.total_cents) - BigInt(d.paid_cents) }))
		.sort((a, b) => (a.due_date < b.due_date ? -1 : a.due_date > b.due_date ? 1 : 0));

	// Documents and payments together, newest first.
	const rows = [
		...c.documents.map((d) => ({ date: d.issue_date, sort: `${d.issue_date} 1 ${String(d.id).padStart(12, "0")}`, doc: d })),
		...c.payments.map((p) => ({ date: p.payment_date, sort: `${p.payment_date} 0 ${String(p.id).padStart(12, "0")}`, pay: p })),
	].sort((a, b) => (a.sort < b.sort ? 1 : -1));
	const payHref = (p) => `#/invoices/${p.document_id}`;
	const how = (p) => (p.matched_entry_id ? "matched deposit" : p.journal_entry_id ? "posted" : "recorded");

	render(
		h("h1", {}, c.name, c.archived ? h("span", { class: "badge void" }, "archived") : null),
		h(
			"div",
			{ class: "actions" },
			h("a", { class: "button primary", href: `#/invoices/new?customer=${c.id}` }, "+ Invoice"),
			h("a", { class: "button", href: `#/quotes/new?customer=${c.id}` }, "+ Quote"),
			h("a", { class: "button", href: `#/estimates/new?customer=${c.id}` }, "+ Estimate"),
			c.archived ? null : h("button", { onclick: () => creditMemoDialog({ customerId: c.id }, (m) => go(`#/credit-memos/${m.id}`)) }, "+ Credit memo"),
			openInvoices.length ? h("button", { onclick: () => receivePaymentDialog(c, openInvoices, reload) }, "Receive payment") : null,
			openInvoices.length ? h("button", { onclick: () => matchDepositsDialog({ customer: c }, reload) }, "Find matching deposits") : null,
			h("a", { class: "button", href: `#/customers/${c.id}/edit` }, "Edit"),
			settings.root ? h("span", { class: "rootmark", title: "Root mode is on" }, "Root") : null,
			settings.root
				? h("button", {
						class: "root",
						onclick: (e) =>
							busy(e.currentTarget, async () => {
								if (!confirm(`Root: delete ${c.name} from Sales with all ${c.documents.length} of their invoices, quotes and estimates? Their entry in Ledger's customer list stays. It can be put back from Ledger's root log.`)) return;
								await api(`/root/customers/${c.id}`, { method: "DELETE" });
								flash(`${c.name} deleted from Sales (root).`);
								go("#/customers");
							}),
					}, "Delete")
				: null,
		),
		h(
			"div",
			{ class: "two" },
			h("table", {}, h("tbody", {}, info.map(([k, v]) => h("tr", {}, h("td", { class: "muted" }, k), h("td", {}, v))))),
			h("div", {}, c.address ? [h("div", { class: "muted" }, "Billing address"), h("div", { class: "box" }, c.address)] : null, c.notes ? [h("div", { class: "muted", style: "margin-top:0.75rem" }, "Notes"), h("div", { class: "box" }, c.notes)] : null),
		),
		h("h2", {}, "Projects", h("span", { class: "spacer" }), h("button", { onclick: () => projectDialog(null, { customerId: c.id }, (p) => go(`#/projects/${p.id}`)) }, "+ Project")),
		projects.length
			? table(
					["Project", "Status", ["Invoiced", "right"], ["Outstanding", "right"]],
					projects.map((p) =>
						h(
							"tr",
							rowLink(`#/projects/${p.id}`),
							h("td", {}, p.name),
							h("td", {}, h("span", { class: `badge ${p.status === "active" ? "open" : "void"}` }, p.status)),
							h("td", { class: "num" }, totalsText(p.totals, "invoiced_cents")),
							h("td", { class: "num" }, totalsText(p.totals, "outstanding_cents")),
						),
					),
				)
			: h("p", { class: "muted" }, "No projects yet."),
		h("h2", {}, "Transactions"),
		rows.length
			? table(
					["Date", "Type", "Number", "Due / valid until", "Status", ["Amount", "right"]],
					rows.map(({ doc: d, pay: p }) =>
						d
							? h(
									"tr",
									rowLink(docHref(d)),
									h("td", {}, d.issue_date),
									h("td", {}, KINDS[d.kind].label),
									h("td", {}, d.number),
									h("td", {}, d.due_date),
									h("td", {}, badge(d)),
									h("td", { class: "num" }, money(d.total_cents, d.currency)),
								)
							: h(
									"tr",
									rowLink(payHref(p)),
									h("td", {}, p.payment_date),
									h("td", {}, "Payment"),
									h("td", {}, "on ", p.invoice_number, p.method ? h("div", { class: "muted" }, [p.method, p.reference].filter(Boolean).join(" · ")) : null),
									h("td", {}, ""),
									h("td", {}, h("span", { class: "badge paid" }, how(p))),
									h("td", { class: "num", style: "color:var(--ok)" }, "−" + money(p.amount_cents, p.currency)),
								),
					),
				)
			: h("p", { class: "muted" }, "Nothing yet."),
	);
}

/** Receive one payment from a customer and spread it over their open invoices (oldest first; editable). */
function receivePaymentDialog(c, invoices, done) {
	const currencies = [...new Set(invoices.map((i) => i.currency))];
	const cur = select("currency", currencies.includes(c.currency) ? c.currency : currencies[0], currencies.map((x) => [x, x]));
	const amount = input("amount", "", { inputmode: "decimal", required: true, placeholder: "0.00" });
	const rowsBody = h("tbody");
	const summary = h("p", { class: "hint" });
	const applyInputs = new Map();
	function drawRows() {
		applyInputs.clear();
		rowsBody.replaceChildren(
			...invoices
				.filter((i) => i.currency === cur.value)
				.map((i) => {
					const inp = input(`apply_${i.id}`, "", { inputmode: "decimal", placeholder: "0.00", style: "max-width:8rem" });
					inp.oninput = showSum;
					applyInputs.set(i, inp);
					return h("tr", {}, h("td", {}, i.number, h("div", { class: "muted" }, `due ${i.due_date}`)), h("td", { class: "num" }, money(i.balance_cents)), h("td", { class: "right" }, inp));
				}),
		);
		spread();
	}
	/** Fills the amounts in oldest first. */
	function spread() {
		let left = parseDec(amount.value, 2) ?? 0n;
		for (const [i, inp] of applyInputs) {
			const take = left > 0n ? (left < i.balance_cents ? left : i.balance_cents) : 0n;
			inp.value = take > 0n ? fmtDec(take, 2) : "";
			left -= take;
		}
		showSum();
	}
	function showSum() {
		let sum = 0n;
		for (const inp of applyInputs.values()) sum += parseDec(inp.value || "0", 2) ?? 0n;
		const total = parseDec(amount.value, 2) ?? 0n;
		const owed = [...applyInputs.keys()].reduce((s, i) => s + i.balance_cents, 0n);
		summary.textContent = `Applied ${money(sum, cur.value)} of ${money(total, cur.value)}. ${c.name} owes ${money(owed, cur.value)}.` + (sum !== total ? " The amounts applied must add up to the payment." : "");
		summary.style.color = sum !== total ? "var(--warn)" : "";
	}
	amount.oninput = spread;
	cur.onchange = drawRows;
	const form = h(
		"form",
		{ method: "dialog" },
		h("h2", {}, `Receive a payment from ${c.name}`),
		h(
			"div",
			{ class: "grid" },
			field("Amount received", amount),
			currencies.length > 1 ? field("Currency", cur) : null,
			field("Date", input("payment_date", todayStr(), { type: "date", required: true })),
			field("Method", input("method", "", { list: "methods-rp", placeholder: "e.g. e-Transfer", maxlength: 50 })),
			field("Reference", input("reference", "", { maxlength: 100, placeholder: "cheque or transfer number" })),
		),
		h("datalist", { id: "methods-rp" }, ["e-Transfer", "Cheque", "Cash", "Credit card", "Wire", "ACH", "PayPal"].map((m) => h("option", { value: m }))),
		h("h2", {}, "Apply to invoices"),
		scroll(h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Invoice"), h("th", { class: "right" }, "Balance"), h("th", { class: "right" }, "Apply"))), rowsBody)),
		summary,
		h("p", { class: "hint" }, "With ledger posting on, each part posts Dr bank / Cr receivable. If the money is already in the bank account from an imported statement, use Find matching deposits instead, so it isn't counted twice."),
		h("div", { class: "actions" }, h("button", { class: "primary", type: "submit" }, "Record payment"), h("button", { type: "button", onclick: closeDialog }, "Cancel")),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			const o = formData(form);
			const allocations = [...applyInputs].filter(([, inp]) => inp.value.trim()).map(([i, inp]) => ({ invoice_id: i.id, amount: inp.value.trim() }));
			const r = await api(`/customers/${c.id}/payments`, { method: "POST", body: { amount: o.amount, payment_date: o.payment_date, method: o.method, reference: o.reference, allocations } });
			closeDialog();
			flash(`Payment recorded on ${r.invoices.map((i) => i.number).join(", ")}.`);
			done();
		});
	};
	drawRows();
	openDialog(form);
}

/**
 * One suggested match, for a person to review: the amounts can be changed
 * (0 leaves an invoice out), then Apply or Reject. Nothing happens otherwise.
 */
function suggestionCard(sug, { showCustomer = true, onDecided = () => {} } = {}) {
	const status = h("div", { class: "actions" });
	const inputs = sug.allocations.map((a) => {
		const inp = input(`amt_${a.invoice_id}`, fmtDec(a.amount_cents, 2), { inputmode: "decimal", style: "max-width:7rem", "aria-label": `Amount for ${a.number}` });
		return { a, inp };
	});
	// Paid some other way since it was suggested: say so instead of letting Apply fail.
	const stale = sug.allocations.filter((a) => a.status !== "open" || BigInt(a.balance_cents) < BigInt(a.amount_cents));
	const decide = (what, fn) =>
		h("button", {
			class: what === "Apply" && sug.confidence === "high" && !stale.length ? "primary" : what === "Reject" ? "danger" : "",
			disabled: what === "Apply" && stale.length > 0,
			onclick: (e) => busy(e.currentTarget, fn),
		}, what);
	status.append(
		decide("Apply", async () => {
			const allocations = inputs.map(({ a, inp }) => ({ invoice_id: a.invoice_id, amount: inp.value.trim() || "0" })).filter((x) => parseDec(x.amount, 2) !== 0n);
			await api(`/payments/suggestions/${sug.id}/apply`, { method: "POST", body: { allocations } });
			status.replaceChildren(h("span", { style: "color:var(--ok)" }, "Applied."));
			onDecided();
		}),
		decide("Reject", async () => {
			await api(`/payments/suggestions/${sug.id}/reject`, { method: "POST", body: {} });
			status.replaceChildren(h("span", { class: "muted" }, "Rejected. This deposit won't be suggested again."));
			onDecided();
		}),
	);
	return h(
		"div",
		{ class: "card", style: "margin-bottom:0.6rem" },
		h(
			"div",
			{},
			h("strong", {}, money(sug.remaining_cents, sug.currency)),
			" deposited ",
			sug.date,
			" ",
			h("span", { class: `badge ${sug.confidence === "high" ? "paid" : sug.confidence === "medium" ? "open" : "draft"}` }, `${sug.confidence}${sug.source === "ai" ? " · AI" : ""}`),
		),
		h("div", { class: "muted" }, sug.description || "(no description)", sug.reference ? ` · ref ${sug.reference}` : ""),
		sug.reason ? h("div", { class: "hint" }, sug.source === "ai" ? "AI: " : "", sug.reason) : null,
		stale.length
			? h(
					"p",
					{ style: "color:var(--warn);margin:0.4rem 0 0" },
					`${stale.map((a) => `${a.number} is ${a.status === "open" ? "partly paid" : a.status}`).join(", ")} since this was suggested. Reject it, or look for new matches.`,
				)
			: null,
		scroll(
			h(
				"table",
				{ style: "margin-top:0.4rem" },
				h("tbody", {}, inputs.map(({ a, inp }) =>
					h(
						"tr",
						{},
						h("td", {}, a.number, showCustomer && a.customer ? h("div", { class: "muted" }, a.customer) : null),
						h("td", { class: "num muted" }, `due ${money(a.balance_cents)}`),
						h("td", { class: "right" }, inp),
					),
				)),
			),
		),
		status,
	);
}

function aiNote(ai) {
	if (!ai) return "";
	if (ai.used) return "Matches marked AI were suggested by Ledger's AI. Check each one; nothing is applied until you approve it.";
	return ai.problem ? `Only exact matches were looked for. ${ai.problem}` : "";
}

/** Looks for matches (saved as suggestions to review) and shows them in a dialog. */
async function matchDepositsDialog({ customer = null } = {}, done) {
	const list = h("div", {}, h("p", { class: "muted" }, "Looking through recent bank deposits…"));
	const note = h("p", { class: "hint" });
	let changed = false;
	const d = openDialog(
		h("h2", {}, customer ? `Deposits that may be from ${customer.name}` : "Deposits that may pay open invoices"),
		note,
		list,
		h("div", { class: "actions" }, h("a", { class: "button", href: "#/payments", onclick: closeDialog }, "All suggestions"), h("button", { type: "button", onclick: closeDialog }, "Close")),
	);
	d.addEventListener("close", () => changed && done(), { once: true });
	let r;
	try {
		r = await api("/payments/match", { method: "POST", body: customer ? { customer_id: customer.id } : {} });
	} catch (e) {
		list.replaceChildren(h("p", { style: "color:var(--danger)" }, e.message));
		return;
	}
	note.textContent = `Checked ${r.deposits_checked} deposit${r.deposits_checked === 1 ? "" : "s"} from the last 90 days against ${r.open_invoices} open invoice${r.open_invoices === 1 ? "" : "s"}. ${aiNote(r.ai)}`;
	list.replaceChildren(
		...(r.suggestions.length
			? r.suggestions.map((sug) => suggestionCard(sug, { showCustomer: !customer, onDecided: () => (changed = true) }))
			: [h("p", { class: "muted" }, "No likely matches. Record payments on the invoice, or use Receive payment.")]),
	);
}

// ---- e-Transfers (Payments tab) ------------------------------------------------------------------

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const amountText = (cents) => fmtDec(cents, 2).replace(/^(-?\d+)$/, "$1.00").replace(/\.(\d)$/, ".$10");

let customersCache = null;
async function customerOptions() {
	customersCache ??= (await api("/customers")).data.map((c) => ({ id: c.id, name: c.company && c.company !== c.name ? `${c.name} (${c.company})` : c.name }));
	return customersCache;
}

/** "Last checked 2:15 PM, 1 new" and what stops the checks, if anything. */
function etransferStatusText(st) {
	const parts = [];
	if (st.gmail_problem) parts.push(st.gmail_problem);
	if (st.last_checked_at) {
		parts.push(`Last checked ${when(st.last_checked_at)}.`);
		if (st.last?.error) parts.push(st.last.error);
	} else if (!st.gmail_problem) parts.push("Not checked yet: press Check for payments to look through the last 30 days of mail.");
	if (st.scheduled) parts.push(`Checks again every ${st.check_hours === 1 ? "hour" : plural(st.check_hours, "hour")}.`);
	else if (st.last_checked_at && st.check_hours === 0) parts.push("Checks only when you press the button (Settings → Sales → e-Transfers).");
	return parts.join(" ");
}

/** What a check found, in a sentence. */
function checkResultText(r) {
	const bits = [`${plural(r.imported, "new e-Transfer")}`];
	if (r.outgoing) bits.push(`${r.outgoing} you sent (ignored)`);
	if (r.skipped) bits.push(`${r.skipped} not imported (see Emails not imported)`);
	return `Checked Gmail: ${bits.join(", ")}.`;
}

/** The suggested invoices of a transfer, as rows. */
function allocationRows(sug) {
	if (!sug) return null;
	return h(
		"div",
		{},
		sug.allocations.length
			? scroll(h("table", { style: "margin-top:0.4rem" }, h("tbody", {}, sug.allocations.map((a) => h("tr", {}, h("td", {}, h("a", { href: `#/invoices/${a.invoice_id}` }, a.number)), h("td", { class: "num" }, money(a.amount_cents)))))))
			: null,
		h("div", { class: "hint" }, sug.reason, sug.allocations.length && sug.left_cents > 0 ? ` ${money(sug.left_cents)} stays unapplied.` : ""),
	);
}

/**
 * One e-Transfer to match: who it is from, what it probably pays, and
 * Confirm (one tap), Change, or Not a payment. Nothing is applied before Confirm.
 */
function transferCard(t, reload) {
	const status = h("div", { class: "actions" });
	const who = t.customer
		? h(
				"div",
				{},
				"Customer: ",
				h("a", { href: `#/customers/${t.customer.id}` }, t.customer.name),
				t.customer_source === "suggested" ? h("span", { class: "hint" }, " (guessed from the name; confirming remembers it)") : null,
				t.customer_source === "remembered" ? h("span", { class: "hint" }, " (remembered)") : null,
			)
		: h("div", { style: "color:var(--warn)" }, "Unknown sender: use Change to choose the customer. Sales remembers it for this name.");
	const confirm = h(
		"button",
		{
			class: "primary",
			disabled: !t.customer || !t.suggestion?.allocations.length,
			onclick: (e) =>
				busy(e.currentTarget, async () => {
					const r = await api(`/etransfers/${t.id}/confirm`, {
						method: "POST",
						body: { customer_id: t.customer.id, allocations: t.suggestion.allocations.map((a) => ({ invoice_id: a.invoice_id, amount: amountText(a.amount_cents) })) },
					});
					flash(`${money(t.remaining_cents)} from ${t.sender_name} applied to ${plural(r.recorded, "invoice")}.`);
					reload();
				}),
		},
		"Confirm",
	);
	status.append(
		confirm,
		h("button", { onclick: () => changeTransferDialog(t, reload).catch(fail) }, "Change"),
		h(
			"button",
			{
				class: "link",
				onclick: (e) =>
					busy(e.currentTarget, async () => {
						await api(`/etransfers/${t.id}/dismiss`, { method: "POST", body: {} });
						flash(`${t.sender_name}'s e-Transfer is set aside as not a customer payment.`);
						reload();
					}),
			},
			"Not a customer payment",
		),
	);
	return h(
		"div",
		{ class: "card", style: "margin-bottom:0.6rem" },
		h(
			"div",
			{},
			h("strong", {}, money(t.remaining_cents, t.currency)),
			" from ",
			h("strong", {}, t.sender_name),
			" · ",
			t.date,
			t.applied_cents > 0 ? h("span", { class: "hint" }, ` (${money(t.applied_cents)} of ${money(t.amount_cents)} applied already)`) : null,
		),
		t.message || t.reference ? h("div", { class: "muted" }, t.message ? `“${t.message}”` : "", t.message && t.reference ? " · " : "", t.reference ? `ref ${t.reference}` : "") : null,
		who,
		t.customer ? allocationRows(t.suggestion) : null,
		status,
	);
}

/** Choose the customer and the amounts for each of their open invoices (0 leaves one out). */
async function changeTransferDialog(t, reload) {
	const customers = await customerOptions();
	const pick = select("customer_id", t.customer?.id ?? "", [["", "Choose the customer…"], ...customers.map((c) => [c.id, c.name])]);
	const rowsBody = h("tbody");
	const sum = h("p", { class: "hint" });
	const inputs = new Map();
	const err = h("p", { style: "color:var(--danger)", hidden: true });
	const total = () => [...inputs.values()].reduce((s, inp) => s + (parseDec(inp.value || "0", 2) ?? 0n), 0n);
	const showSum = () => {
		const left = BigInt(t.remaining_cents) - total();
		sum.textContent = left >= 0n ? `${money(total())} applied, ${money(left)} left unapplied.` : `That's ${money(-left)} more than the e-Transfer.`;
	};
	async function load() {
		inputs.clear();
		rowsBody.replaceChildren();
		if (!pick.value) return void (sum.textContent = "");
		const r = await api(`/etransfers/${t.id}/suggest?customer_id=${encodeURIComponent(pick.value)}`);
		const by = new Map((r.suggestion?.allocations ?? []).map((a) => [String(a.invoice_id), a.amount_cents]));
		if (!r.invoices.length) {
			rowsBody.append(h("tr", {}, h("td", { colspan: 4, class: "muted" }, `${r.customer.name} has no open invoices in ${t.currency}. Save links the name to them; the payment stays unapplied.`)));
		}
		for (const i of r.invoices) {
			const inp = input(`amt_${i.id}`, by.has(String(i.id)) ? amountText(by.get(String(i.id))) : "", { inputmode: "decimal", placeholder: "0.00", style: "max-width:7rem", "aria-label": `Amount for ${i.number}`, oninput: showSum });
			inputs.set(String(i.id), inp);
			rowsBody.append(h("tr", {}, h("td", {}, i.number), h("td", { class: "muted" }, `due ${i.due_date}`), h("td", { class: "num" }, money(i.balance_cents)), h("td", { class: "right" }, inp)));
		}
		showSum();
	}
	pick.addEventListener("change", () => load().catch(fail));
	const save = h("button", {
		class: "primary",
		onclick: (e) =>
			busy(e.currentTarget, async () => {
				err.hidden = true;
				if (!pick.value) throw new Error("Choose the customer first.");
				const allocations = [...inputs].map(([id, inp]) => ({ invoice_id: Number(id), amount: inp.value.trim() || "0" })).filter((a) => parseDec(a.amount, 2) !== 0n);
				try {
					const r = await api(`/etransfers/${t.id}/confirm`, { method: "POST", body: { customer_id: Number(pick.value), allocations } });
					closeDialog();
					flash(r.recorded ? `Applied to ${plural(r.recorded, "invoice")}.` : "Customer saved; the payment stays unapplied.");
					reload();
				} catch (x) {
					err.textContent = x.message;
					err.hidden = false;
				}
			}),
	}, "Confirm");
	openDialog(
		h("h2", {}, `${money(t.remaining_cents, t.currency)} from ${t.sender_name}`),
		h("p", { class: "hint" }, "Who sent it? Sales remembers the customer for this name. Then the amount for each invoice it pays; a part payment is fine."),
		field("Customer", pick),
		scroll(h("table", { style: "margin-top:0.6rem" }, h("tbody", {}, rowsBody))),
		sum,
		err,
		h("div", { class: "actions" }, save, h("button", { type: "button", onclick: closeDialog }, "Cancel")),
	);
	await load();
}

/** Lists that open on demand: matched, set aside, and emails that weren't imported. */
function lazyDetails(title, loadRows) {
	const body = h("div", {}, h("p", { class: "muted" }, "Loading…"));
	let loaded = false;
	return h(
		"details",
		{
			style: "margin:0.5rem 0",
			ontoggle: (e) => {
				if (!e.currentTarget.open || loaded) return;
				loaded = true;
				loadRows()
					.then((nodes) => body.replaceChildren(...nodes))
					.catch((x) => body.replaceChildren(h("p", { style: "color:var(--danger)" }, x.message)));
			},
		},
		h("summary", {}, title),
		body,
	);
}

/** Payments tab: e-Transfers to match, then bank deposits that may pay open invoices. */
async function paymentsView() {
	const [{ data }, settings, st, transfers] = await Promise.all([api("/payments/suggestions"), api("/settings"), api("/etransfers/status"), api("/etransfers")]);
	const reload = () => paymentsView().catch(fail);
	const stLine = h("p", { class: "hint" }, etransferStatusText(st));
	const tList = h("div");
	const drawTransfers = (items) =>
		tList.replaceChildren(
			...(items.length ? items.map((t) => transferCard(t, reload)) : [h("p", { class: "muted" }, "No e-Transfers waiting.")]),
		);
	const check = h("button", {
		class: "primary",
		disabled: Boolean(st.gmail_problem),
		onclick: (e) =>
			busy(e.currentTarget, async () => {
				const r = await api("/etransfers/check", { method: "POST", body: {} });
				flash(checkResultText(r));
				drawTransfers(r.data);
				stLine.textContent = etransferStatusText(await api("/etransfers/status"));
			}),
	}, "Check for payments");

	const note = h("p", { class: "hint" });
	const list = h("div");
	const draw = (items) =>
		list.replaceChildren(
			...(items.length
				? items.map((sug) => suggestionCard(sug, { onDecided: () => {} }))
				: [h("p", { class: "muted" }, "No suggestions waiting. Look for new matches to check recent bank deposits against open invoices.")]),
		);
	const look = h("button", {
		onclick: (e) =>
			busy(e.currentTarget, async () => {
				const r = await api("/payments/match", { method: "POST", body: {} });
				note.textContent = `Checked ${r.deposits_checked} deposit${r.deposits_checked === 1 ? "" : "s"} against ${r.open_invoices} open invoice${r.open_invoices === 1 ? "" : "s"}; ${r.found} match${r.found === 1 ? "" : "es"} found. ${aiNote(r.ai)}`;
				draw(r.suggestions);
			}),
	}, "Look for new matches");
	note.textContent = settings.ai?.available
		? "Matches come from exact rules and from Ledger's AI. Nothing is applied until you approve it."
		: `Matches come from exact rules (amount, invoice number). ${settings.ai?.problem ?? ""}`;

	const transferRows = (items, extra) =>
		items.length
			? [table(["Date", "From", "Customer", ["Amount", "num"], ""], items.map((t) => h("tr", {}, h("td", {}, t.date), h("td", {}, t.sender_name, t.message ? h("div", { class: "hint" }, `“${t.message}”`) : null), h("td", {}, t.customer?.name ?? "—"), h("td", { class: "num" }, money(t.amount_cents)), h("td", { class: "right" }, extra?.(t) ?? ""))))]
			: [h("p", { class: "muted" }, "None.")];
	render(
		h("h1", {}, "Payments to match", h("span", { class: "spacer" }), check),
		h("p", { class: "muted" }, "Interac e-Transfers deposited into your account, read from Gmail. Confirm who each is from and which invoices it pays; nothing is applied until you do."),
		stLine,
		tList,
		lazyDetails("Matched e-Transfers", async () => transferRows((await api("/etransfers?show=done")).data)),
		lazyDetails("Not customer payments", async () =>
			transferRows((await api("/etransfers?show=dismissed")).data, (t) =>
				h("button", { class: "link", onclick: (e) => busy(e.currentTarget, async () => (await api(`/etransfers/${t.id}/restore`, { method: "POST", body: {} }), reload())) }, "Put back"),
			),
		),
		lazyDetails("Emails not imported", async () => {
			const { data: rows } = await api("/etransfers/skipped");
			return rows.length
				? [
						h("p", { class: "hint" }, "Emails from payments.interac.ca (or claiming to be) that Sales left alone. A failed authenticity check usually means a forged email: don't click its links."),
						table(["Received", "Subject", "Why"], rows.map((r) => h("tr", {}, h("td", {}, when(r.received_at ?? r.checked_at)), h("td", {}, r.subject || "(no subject)", r.from_address ? h("div", { class: "hint" }, r.from_address) : null), h("td", { style: r.outcome === "skipped" && r.reason.startsWith("Failed") ? "color:var(--danger)" : "" }, r.reason)))),
					]
				: [h("p", { class: "muted" }, "None.")];
		}),
		h("h2", { style: "display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap" }, "Bank deposits to review", h("span", { class: "spacer" }), look),
		h("p", { class: "muted" }, "Bank deposits already in the books that may pay open invoices. Change an amount if it's not right, then Apply, or Reject it if the deposit isn't a payment for these invoices."),
		note,
		list,
	);
	drawTransfers(transfers.data);
	draw(data);
}

// ---- what customers owe ----------------------------------------------------------------------------

/** A reminder to edit, then copy or open in your own mail app. Sales doesn't send it. */
async function reminderDialog(inv) {
	const d = await api(`/owing/${inv.id}/reminder`);
	const to = input("to", d.to, { type: "email", placeholder: "customer@example.com" });
	const cc = input("cc", d.cc);
	const subject = input("subject", d.subject);
	const bodyText = textarea("body", d.body, { rows: 12 });
	const mailto = () => {
		const qs = [["cc", cc.value.trim()], ["subject", subject.value], ["body", bodyText.value]].filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
		return `mailto:${encodeURIComponent(to.value.trim()).replace(/%40/g, "@").replace(/%2C/gi, ",")}${qs ? `?${qs}` : ""}`;
	};
	const open = h("a", { class: "button primary", href: mailto(), target: "_blank", rel: "noopener" }, "Open in my mail app");
	for (const el of [to, cc, subject, bodyText]) el.addEventListener("input", () => open.setAttribute("href", mailto()));
	const copy = h("button", {
		type: "button",
		onclick: async () => {
			const text = `To: ${to.value}${cc.value ? `\nCc: ${cc.value}` : ""}\nSubject: ${subject.value}\n\n${bodyText.value}`;
			try {
				await navigator.clipboard.writeText(text);
				flash("Reminder copied. Paste it into your email.");
			} catch {
				bodyText.select();
				flash("Select-all is done: copy with Ctrl+C (⌘C), then paste it into your email.", "error");
			}
		},
	}, "Copy");
	openDialog(
		h("h2", {}, `Reminder for ${inv.number}`),
		h("p", { class: "hint" }, "Edit it as you like, then send it yourself from your mail app. Sales never sends reminders."),
		h("div", { class: "grid" }, field("To", to), field("Cc", cc), field("Subject", subject, "wide"), field("Message", bodyText, "wide")),
		h("div", { class: "actions" }, open, copy, h("button", { type: "button", onclick: closeDialog }, "Close")),
	);
}

const totalsLine = (list) => (list.length ? list.map((x) => money(x.cents, x.currency)).join(" + ") : money(0));

/** Owing tab: each customer's unpaid and part-paid invoices, how late, and a reminder for those due soon. */
async function owingView() {
	const r = await api("/owing");
	const overdueText = (days) => (days > 0 ? `${plural(days, "day")} overdue` : "");
	render(
		h("h1", {}, "Owing"),
		h("p", { class: "muted" }, r.customers.length ? `${plural(r.customers.length, "customer")} owe ${totalsLine(r.totals)}. Reminders are offered for invoices due within 7 days or overdue; you edit and send them yourself.` : "Nobody owes anything. Every issued invoice is paid."),
		r.customers.map((c) =>
			h(
				"section",
				{ style: "margin-bottom:1.25rem" },
				h("h2", { style: "display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap" }, h("a", { href: `#/customers/${c.id}` }, c.name), h("span", { class: "spacer" }), h("span", { class: "num" }, totalsLine(c.totals))),
				table(
					["Invoice", "Due", ["Overdue", "num"], ["Total", "num"], ["Owing", "num"], ""],
					c.invoices.map((i) =>
						h(
							"tr",
							{},
							h("td", {}, h("a", { href: `#/invoices/${i.id}` }, i.number), i.part_paid ? h("span", { class: "badge open", style: "margin-left:0.4rem" }, "part paid") : null),
							h("td", {}, i.due_date),
							h("td", { class: "num", style: i.days_overdue > 0 ? "color:var(--warn)" : "" }, overdueText(i.days_overdue) || "—"),
							h("td", { class: "num" }, money(i.total_cents)),
							h("td", { class: "num" }, money(i.owing_cents, i.currency)),
							h("td", { class: "right" }, i.reminder ? h("button", { onclick: () => reminderDialog(i).catch(fail) }, "Reminder") : ""),
						),
					),
				),
			),
		),
	);
}

// ---- categories ----------------------------------------------------------------------------------

async function loadAccounts() {
	return (await api("/accounts").catch(() => ({ data: [] }))).data;
}

/**
 * Asks Ledger to open its New account dialog over this page (Ledger ≥ 0.11.3);
 * resolves to the account it created, or null if cancelled.
 */
function newAccount(defaults = {}) {
	const id = crypto.randomUUID();
	return new Promise((resolve) => {
		addEventListener("message", function on(e) {
			if (e.origin !== location.origin || e.data?.type !== "ledger-new-account-result" || e.data.id !== id) return;
			removeEventListener("message", on);
			resolve(e.data.account ?? null);
		});
		parent.postMessage({ type: "ledger-new-account", id, defaults }, location.origin);
	});
}

const NEW_ACCOUNT = "__new__";

/** Accounts in chart order with sub-accounts right under their parent: [{ a, depth }]. */
function accountTree(list) {
	const codes = new Set(list.map((a) => a.code));
	const kids = new Map();
	for (const a of list) {
		const p = a.parent_code && codes.has(a.parent_code) ? a.parent_code : "";
		if (!kids.has(p)) kids.set(p, []);
		kids.get(p).push(a);
	}
	const out = [];
	const walk = (p, depth) => {
		for (const a of (kids.get(p) ?? []).sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true }))) {
			out.push({ a, depth });
			if (depth < 6) walk(a.code, depth + 1);
		}
	};
	walk("", 0);
	return out;
}

/**
 * A <select> of ledger accounts in one currency, preferring the given types,
 * ending with "+ New account…" (Ledger's dialog; the new account is added and
 * selected, and `accounts` gets it too so other dropdowns offer it).
 */
function accountSelect(name, accounts, cur, types, value) {
	let list = accounts.filter((a) => a.currency === cur && types.includes(a.type));
	if (!list.length) list = accounts.filter((a) => a.currency === cur);
	// Bank and credit card accounts come first, then the rest as a tree.
	const isBank = (a) => a.kind === "chequing" || a.kind === "savings" || a.kind === "credit_card";
	const opts = [
		["", "— none —"],
		...list.filter(isBank).map((a) => [a.code, `${a.code} ${a.name}`]),
		...accountTree(list.filter((a) => !isBank(a))).map(({ a, depth }) => [a.code, `${"\u00a0\u00a0\u00a0".repeat(depth)}${a.code} ${a.name}`]),
	];
	if (value && !opts.some(([v]) => v === value)) opts.push([value, value]);
	opts.push([NEW_ACCOUNT, "+ New account…"]);
	const sel = select(name, value ?? "", opts);
	let last = sel.value;
	sel.addEventListener("change", async () => {
		if (sel.value !== NEW_ACCOUNT) {
			last = sel.value;
			return;
		}
		sel.value = last;
		const a = await newAccount({ type: types[0], currency: cur });
		if (!a) return;
		if (!accounts.some((x) => x.code === a.code)) accounts.push(a);
		if (a.currency === cur) {
			sel.insertBefore(h("option", { value: a.code }, `${a.code} ${a.name}`), sel.lastElementChild);
			sel.value = last = a.code;
		} else flash(`Created ${a.code} ${a.name}, but it's in ${a.currency}, not ${cur}.`, "error");
	});
	return sel;
}

async function categoryList(range = {}) {
	const [cats, taxes, accounts, settings] = await Promise.all([api(`/categories?${new URLSearchParams(range)}`), api("/taxes"), loadAccounts(), api("/settings")]);
	const taxName = (ids) => (ids === null ? "default" : ids.map((t) => taxes.data.find((x) => String(x.id) === String(t))?.name ?? "?").join(" + ") || "none");
	const sales = (list) => (list.length ? list.map((s) => money(s.cents, s.currency)).join(", ") : "—");
	const from = input("from", cats.from, { type: "date" });
	const to = input("to", cats.to, { type: "date" });
	const reload = () => categoryList({ from: from.value, to: to.value }).catch(fail);
	from.onchange = to.onchange = reload;
	render(
		h("h1", {}, "Categories", h("span", { class: "spacer" }), settings.is_admin ? h("button", { class: "primary", onclick: () => categoryDialog(null, taxes.data, accounts, settings, reload) }, "+ New category") : null),
		h("p", { class: "muted" }, "Each category tracks its sales to a revenue account. When an invoice is issued (with ledger posting on), each line's amount is credited to its category's account."),
		h("div", { class: "filters" }, h("span", { class: "muted" }, "Sales from"), from, h("span", { class: "muted" }, "to"), to),
		table(
			["Category", "Revenue account (CAD)", "Revenue account (USD)", "Taxes", ["Sales (issued invoices)", "right"], ""],
			[
				...cats.data.map((c) =>
					h(
						"tr",
						{},
						h("td", {}, h("strong", {}, c.name), c.active ? null : h("span", { class: "muted" }, " (off)"), c.description ? h("div", { class: "muted" }, c.description) : null),
						h("td", {}, c.accounts.CAD ?? h("span", { class: "muted" }, settings.accounts?.CAD?.revenue ? `default (${settings.accounts.CAD.revenue})` : "—")),
						h("td", {}, c.accounts.USD ?? h("span", { class: "muted" }, settings.accounts?.USD?.revenue ? `default (${settings.accounts.USD.revenue})` : "—")),
						h("td", {}, taxName(c.tax_ids)),
						h("td", { class: "num" }, sales(c.sales)),
						h("td", { class: "right" }, settings.is_admin ? h("button", { class: "link", onclick: () => categoryDialog(c, taxes.data, accounts, settings, reload) }, "Edit") : null),
					),
				),
				cats.uncategorized.length ? h("tr", {}, h("td", { class: "muted" }, "No category"), h("td"), h("td"), h("td"), h("td", { class: "num" }, sales(cats.uncategorized)), h("td")) : null,
				cats.data.length ? null : h("tr", {}, h("td", { colspan: 6, class: "muted" }, "No categories yet. Add some, e.g. Labour, Materials, Consulting.")),
			],
		),
	);
}

function categoryDialog(cat, taxes, accounts, settings, done) {
	const c = cat ?? { name: "", description: "", accounts: {}, tax_ids: null, active: true };
	const customTaxes = h("input", { type: "checkbox", checked: c.tax_ids !== null });
	const picker = taxPicker(taxes, c.tax_ids ?? settings.default_tax_ids);
	const pickerWrap = h("div", { hidden: c.tax_ids === null }, picker.el, h("p", { class: "hint" }, "Choose none for zero-rated or exempt sales."));
	customTaxes.onchange = () => (pickerWrap.hidden = !customTaxes.checked);
	const form = h(
		"form",
		{ method: "dialog" },
		h("h2", {}, cat ? `Edit ${cat.name}` : "New category"),
		field("Name", input("name", c.name, { required: true, maxlength: 100 })),
		field("Description", input("description", c.description, { maxlength: 500 })),
		h(
			"div",
			{ class: "grid" },
			field("Revenue account (CAD)", accountSelect("acct_CAD", accounts, "CAD", ["revenue"], c.accounts.CAD)),
			field("Revenue account (USD)", accountSelect("acct_USD", accounts, "USD", ["revenue"], c.accounts.USD)),
		),
		h("p", { class: "hint" }, "Left empty, the default revenue account under Settings → Sales is used."),
		h("label", { class: "check" }, customTaxes, h("span", {}, "Lines in this category get specific taxes")),
		pickerWrap,
		cat ? h("label", { class: "check" }, h("input", { type: "checkbox", name: "active", checked: c.active }), h("span", {}, "Active (offered on new lines)")) : null,
		h(
			"div",
			{ class: "actions" },
			h("button", { class: "primary", type: "submit" }, "Save"),
			h("button", { type: "button", onclick: closeDialog }, "Cancel"),
			h("span", { class: "spacer" }),
			cat
				? h("button", {
						type: "button",
						class: "danger",
						onclick: (e) =>
							busy(e.currentTarget, async () => {
								if (!confirm(`Delete category ${cat.name}?`)) return;
								await api(`/categories/${cat.id}`, { method: "DELETE" });
								closeDialog();
								flash(`Deleted ${cat.name}.`);
								done();
							}),
					}, "Delete")
				: null,
		),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			const o = formData(form);
			const body = { name: o.name, description: o.description, accounts: { CAD: o.acct_CAD, USD: o.acct_USD }, tax_ids: customTaxes.checked ? picker.get() : null };
			if (cat) body.active = o.active;
			await (cat ? api(`/categories/${cat.id}`, { method: "PUT", body }) : api("/categories", { method: "POST", body }));
			closeDialog();
			flash(`Category ${o.name} saved.`);
			done();
		});
	};
	openDialog(form);
}

// ---- setup (the pages on the tabs of Ledger's Settings → Sales) --------------------------------

const SETTINGS_HREF = "/settings/m/sales";
const settingsLink = (label = "Settings → Sales") => h("a", { href: SETTINGS_HREF, target: "_top" }, label);

function taxDialog(tax, accounts, done) {
	const t = tax ?? { name: "", rate: 0, accounts: {}, active: true, is_default: false };
	const form = h(
		"form",
		{ method: "dialog" },
		h("h2", {}, tax ? `Edit ${tax.name}` : "New tax"),
		h("div", { class: "grid" }, field("Name (shown on documents)", input("name", t.name, { required: true, maxlength: 30, placeholder: "e.g. GST" })), field("Rate (%)", input("rate", fmtDec(t.rate, 3), { required: true, inputmode: "decimal" }))),
		h(
			"div",
			{ class: "grid" },
			field("Account it's owed to (CAD)", accountSelect("acct_CAD", accounts, "CAD", ["liability"], t.accounts.CAD)),
			field("Account it's owed to (USD)", accountSelect("acct_USD", accounts, "USD", ["liability"], t.accounts.USD)),
		),
		h("p", { class: "hint" }, "Tax collected is credited to this account when an invoice is posted, e.g. 2200 GST/HST payable. Changing a rate doesn't change documents already saved."),
		h("label", { class: "check" }, h("input", { type: "checkbox", name: "active", checked: t.active }), h("span", {}, "On (offered on lines)")),
		h("label", { class: "check" }, h("input", { type: "checkbox", name: "is_default", checked: t.is_default }), h("span", {}, "Add to new lines by default")),
		h(
			"div",
			{ class: "actions" },
			h("button", { class: "primary", type: "submit" }, "Save"),
			h("button", { type: "button", onclick: closeDialog }, "Cancel"),
			h("span", { class: "spacer" }),
			tax
				? h("button", {
						type: "button",
						class: "danger",
						onclick: (e) =>
							busy(e.currentTarget, async () => {
								if (!confirm(`Delete tax ${tax.name}?`)) return;
								await api(`/taxes/${tax.id}`, { method: "DELETE" });
								closeDialog();
								flash(`Deleted ${tax.name}.`);
								done();
							}),
					}, "Delete")
				: null,
		),
	);
	form.onsubmit = (e) => {
		e.preventDefault();
		busy(e.submitter, async () => {
			const o = formData(form);
			const body = { name: o.name, rate: o.rate, active: o.active, is_default: o.is_default, accounts: { CAD: o.acct_CAD, USD: o.acct_USD } };
			await (tax ? api(`/taxes/${tax.id}`, { method: "PUT", body }) : api("/taxes", { method: "POST", body }));
			closeDialog();
			flash(`Tax ${o.name} saved.`);
			done();
		});
	};
	openDialog(form);
}

/** Taxes, document numbering and the email check: what Ledger's settings form can't hold. */
const DOC_TABS = [
	{ kind: "invoice", label: "Invoices", days: "Payment terms (days until due)", daysHint: "A customer's own terms win.", terms: "Terms printed on invoices", placeholders: "{{number}} {{customer}} {{company}} {{total}} {{balance}} {{issue_date}} {{due_date}} {{business}}" },
	{ kind: "quote", label: "Quotes", days: "Valid for (days)", daysHint: "", terms: "Terms printed on quotes", placeholders: "{{number}} {{customer}} {{company}} {{total}} {{issue_date}} {{due_date}} {{valid_until}} {{business}}" },
	{ kind: "estimate", label: "Estimates", days: "Valid for (days)", daysHint: "", terms: "Terms printed on estimates", placeholders: "{{number}} {{customer}} {{company}} {{total}} {{issue_date}} {{due_date}} {{valid_until}} {{business}}" },
];

/** Settings for one kind of document (invoice, quote or estimate): numbering, days, printed terms, email text. */
async function documentSettingsForm(kind, admin) {
	const { data } = await api("/document-settings");
	const t = DOC_TABS.find((x) => x.kind === kind);
	const holder = h("div", {});
	const show = (d) => {
		const opts = { disabled: !admin };
		const prefix = input("number_prefix", d.number_prefix, { maxlength: 20, ...opts });
		const next = input("next_number", d.next_number, { type: "number", min: 1, ...opts });
		const preview = h("p", { class: "hint" });
		const updatePreview = () => (preview.textContent = `Next number: ${prefix.value}${String(next.value || 1).padStart(4, "0")}. Numbers already used are skipped.`);
		prefix.oninput = next.oninput = updatePreview;
		updatePreview();
		const form = h(
			"form",
			{ autocomplete: "off" },
			h("div", { class: "grid" }, field("Number prefix", prefix), field("Next number", next), field(t.days, input("days", d.days, { type: "number", min: 0, max: 365, ...opts }))),
			preview,
			t.daysHint ? h("p", { class: "hint" }, t.daysHint) : null,
			field(t.terms, textarea("terms", d.terms, { rows: 2, maxlength: 5000, ...opts }), "wide"),
			field("Email subject", input("email_subject", d.email_subject, { maxlength: 300, required: true, ...opts }), "wide"),
			field("Email message", textarea("email_message", d.email_message, { rows: 6, maxlength: 10000, required: true, ...opts }), "wide"),
			h("p", { class: "hint" }, `Placeholders: ${t.placeholders}`),
			admin ? h("div", { class: "actions" }, h("button", { class: "primary", type: "submit" }, `Save ${t.label.toLowerCase()} settings`)) : null,
		);
		form.onsubmit = (e) => {
			e.preventDefault();
			busy(e.submitter, async () => {
				const saved = await api(`/document-settings/${kind}`, { method: "PUT", body: formData(form) });
				flash(`${t.label} settings saved.`);
				show(saved);
			});
		};
		holder.replaceChildren(form);
	};
	show(data.find((d) => d.kind === kind));
	return holder;
}

/**
 * One section of Sales' settings, each on its own tab of Settings → Sales
 * (the tabs are Ledger's, declared in ledger-module.json): "email",
 * "invoice", "quote", "estimate" or "taxes".
 */
async function setupView(section) {
	const s = await api("/settings");
	const admin = s.is_admin;
	const onlyAdmin = admin ? null : h("p", { class: "muted" }, "Only an admin can change these.");

	if (section === "email") {
		const em = s.email;
		const testEmail = async () => {
			const to = prompt("Send a test email to:", em.from || s.business_email);
			if (!to) return;
			const r = await api("/settings/test-email", { method: "POST", body: { to } });
			flash(`Test email sent to ${r.to.join(", ")}. ${r.server_reply}`);
		};
		return render(
			em.ready
				? h("p", {}, em.via === "mail" ? `Sending through Ledger's mailbox (${em.from}).` : `Sending through Sales' own mail server settings as ${em.from}. Ledger has a shared mailbox (Settings → Mail) that works with any mail provider; switch to it above when it's connected.`)
				: h("p", { style: "color:var(--warn)" }, em.problem),
			h("p", { class: "hint" }, "To connect Ledger's mailbox, or let Sales send through it, go to ", h("a", { href: "/settings/mail", target: "_top" }, "Settings → Mail"), "."),
			admin ? h("div", { class: "actions" }, h("button", { type: "button", disabled: !em.ready, onclick: (e) => busy(e.currentTarget, testEmail) }, "Send a test email")) : null,
			onlyAdmin,
		);
	}

	if (DOC_TABS.some((t) => t.kind === section)) return render(await documentSettingsForm(section, admin), onlyAdmin);

	// Taxes.
	const [accounts, taxes] = await Promise.all([loadAccounts(), api("/taxes")]);
	const reload = () => setupView(section).catch(fail);
	const edit = (t) => (admin ? h("button", { type: "button", class: "link", onclick: () => taxDialog(t, accounts, reload) }, "Edit") : null);
	render(
		h("p", { class: "hint" }, "GST is set up and on. Turn on the others you collect (HST, PST, QST) and set the account each is owed to. A line can carry several, e.g. GST + PST."),
		table(
			["Tax", ["Rate", "right"], "CAD account", "USD account", "Status", ""],
			taxes.data.map((t) =>
				h(
					"tr",
					{},
					h("td", {}, h("strong", {}, t.name), t.is_default ? h("span", { class: "muted" }, " (default)") : null),
					h("td", { class: "num" }, pct(t.rate)),
					h("td", {}, t.accounts.CAD ?? h("span", { class: "muted" }, "—")),
					h("td", {}, t.accounts.USD ?? h("span", { class: "muted" }, "—")),
					h("td", {}, t.active ? "on" : h("span", { class: "muted" }, "off")),
					h("td", { class: "right" }, edit(t)),
				),
			),
		),
		admin ? h("div", { class: "actions" }, h("button", { type: "button", onclick: () => taxDialog(null, accounts, reload) }, "+ Add tax")) : null,
		onlyAdmin,
	);
}

// ---- start ----------------------------------------------------------------------------------------

// Ledger's search bar and dashboard link to /apps/sales?open=invoices/31 (or
// customers/move, customers/import/5, invoices?status=overdue); the value
// becomes this page's route.
const OPEN_ROUTE = /^[a-z]+(\/[a-z]+)?(\/\d+)?(\?[a-z_]+=[a-z0-9_]+)?$/;
function openFromQuery() {
	const open = new URLSearchParams(location.search).get("open") ?? "";
	return OPEN_ROUTE.test(open) ? `#/${open}` : "";
}

if (document.body.dataset.page === "setup") {
	setupView(document.body.dataset.section).catch(fail);
} else {
	route();
}
