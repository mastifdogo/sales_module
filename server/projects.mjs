// Projects (0.17.0): a piece of work for one customer, a grouping inside
// Sales (nothing in the chart of accounts). Since 0.24.0, on a Ledger with
// shared projects (Ledger 0.46.0, ctx.projects), each project stands for one in
// Ledger's Projects list, which every module shares: its name, notes and open
// or closed are managed there (and here, which changes them there), and
// projects added there for a Sales customer show up here. Invoices, quotes and estimates
// can belong to a project (documents.project_id), and so can billable costs
// before they are invoiced (project_costs, by Ledger's journal line), so a
// project shows what was quoted, invoiced, paid and is still owed for it.

import { CURRENCIES } from "./common.mjs";

export function projectRoutes(ctx, h, billable) {
	const { T, q, bad, notFound, conflict, body, text, id, isId, CUSTOMERS } = h;

	// Per currency: quoted (quotes and estimates not declined), invoiced (issued
	// invoices), paid (on them; an invoice tagged paid in Ledger counts in full)
	// and outstanding (what's still owed).
	const TOTALS = (alias) => `(
		SELECT coalesce(jsonb_agg(t ORDER BY t.currency), '[]') FROM (
			SELECT d.currency,
			       sum(CASE WHEN d.kind <> 'invoice' AND d.status <> 'declined' THEN d.total_cents ELSE 0 END)::bigint AS quoted_cents,
			       sum(CASE WHEN d.kind = 'invoice' AND d.status IN ('open', 'paid') THEN d.total_cents ELSE 0 END)::bigint AS invoiced_cents,
			       sum(CASE WHEN d.kind = 'invoice' AND d.status IN ('open', 'paid')
			                THEN CASE WHEN d.status = 'open' AND d.paid_by_tag THEN d.total_cents ELSE d.paid_cents END ELSE 0 END)::bigint AS paid_cents,
			       sum(CASE WHEN d.kind = 'invoice' AND d.status = 'open' AND NOT d.paid_by_tag THEN d.total_cents - d.paid_cents ELSE 0 END)::bigint AS outstanding_cents
			  FROM ${T("documents")} d WHERE d.project_id = ${alias}.id GROUP BY d.currency
		) t) AS totals`;

	const SELECT = `
		SELECT p.id, p.customer_id, p.name, p.notes, p.status, p.created_by, p.created_at, p.updated_at, p.ledger_project_id,
		       c.name AS customer_name, c.company AS customer_company, c.currency AS customer_currency,
		       (SELECT count(*)::int FROM ${T("documents")} d WHERE d.project_id = p.id) AS document_count,
		       ${TOTALS("p")}
		  FROM ${T("projects")} p JOIN ${CUSTOMERS} c ON c.id = p.customer_id`;

	async function getProject(pid) {
		const { rows } = await q(`${SELECT} WHERE p.id = $1`, [String(pid)]);
		if (!rows[0]) throw notFound("project");
		return rows[0];
	}

	function input(o, partial) {
		const out = {};
		if (!partial || "name" in o) {
			out.name = text(o, "name", 120, { required: true });
		}
		if (!partial || "notes" in o) out.notes = text(o, "notes", 5000, { multiline: true });
		if ("status" in o) {
			if (!["active", "closed"].includes(o.status)) throw bad("status must be active or closed");
			out.status = o.status;
		}
		return out;
	}

	const nameTaken = (e) => {
		if (e?.code === "23505") throw conflict("this customer already has a project with that name");
		throw e;
	};

	// ---- Ledger's shared projects (Ledger 0.46.0) -------------------------------------------
	/**
	 * Brings the projects here in line with Ledger's Projects: those that stand for one take its
	 * name, notes, status and (when it is a Sales customer) customer; active ones there for a Sales
	 * customer that aren't here yet get a row. Nothing on an older Ledger.
	 */
	async function follow() {
		if (!ctx.projects) return;
		const all = await ctx.projects.list({ status: "all" });
		const byId = new Map(all.map((lp) => [String(lp.id), lp]));
		const { rows: custs } = await q(`SELECT c.id, c.entity_id FROM ${CUSTOMERS} c WHERE c.entity_id IS NOT NULL`);
		const customerOf = new Map(custs.map((c) => [String(c.entity_id), String(c.id)]));
		const { rows: mine } = await q(`SELECT id, customer_id, name, notes, status, ledger_project_id FROM ${T("projects")}`);
		const linked = new Set();
		for (const r of mine) {
			if (r.ledger_project_id === null) continue;
			linked.add(String(r.ledger_project_id));
			const lp = byId.get(String(r.ledger_project_id));
			if (!lp) continue; // gone for now (a restore, root mode): keep what is here
			const want = { name: lp.name.slice(0, 120), notes: lp.notes.slice(0, 5000), status: lp.status };
			const customer = lp.entity_id === null ? undefined : customerOf.get(String(lp.entity_id));
			if (customer) want.customer_id = customer;
			const cols = Object.keys(want).filter((k) => String(r[k]) !== String(want[k]));
			if (!cols.length) continue;
			// A name another project of the customer has here already: left as it is.
			await q(`UPDATE ${T("projects")} SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1`, [r.id, ...cols.map((k) => want[k])]).catch(
				(e) => e?.code === "23505" || Promise.reject(e),
			);
		}
		for (const lp of all) {
			if (lp.status !== "active" || lp.entity_id === null || linked.has(String(lp.id))) continue;
			const customer = customerOf.get(String(lp.entity_id));
			if (!customer) continue;
			await q(
				`INSERT INTO ${T("projects")} (customer_id, name, notes, ledger_project_id, created_by)
				 SELECT $1, $2, $3, $4, 'ledger'
				  WHERE NOT EXISTS (SELECT 1 FROM ${T("projects")} WHERE customer_id = $1 AND lower(name) = lower($2))
				 ON CONFLICT DO NOTHING`,
				[customer, lp.name.slice(0, 120), lp.notes.slice(0, 5000), String(lp.id)],
			);
		}
	}
	const followSafely = () => follow().catch((e) => ctx.log.warn("could not follow Ledger's projects", { error: String(e?.message ?? e) }));
	if (ctx.projects)
		ctx.projects.onChange((c) => {
			if (c.module_id !== ctx.id) return followSafely();
		});

	/** The Ledger project for a project here: the one of that name for its customer, made (or opened again) if needed. */
	async function ledgerProjectFor(customerId, name, notes) {
		const { rows } = await q(`SELECT entity_id FROM ${CUSTOMERS} c WHERE c.id = $1`, [String(customerId)]);
		if (!rows[0]?.entity_id) return null; // a customer from before 0.7.0 not moved to Ledger's list yet: Sales only
		return ctx.projects.ensure(name, Number(rows[0].entity_id), { notes });
	}

	// Moves the projects here that aren't in Ledger's Projects yet there (a person asks for it).
	ctx.route("POST", "/projects/to-ledger", async () => {
		if (!ctx.projects) throw conflict("this Ledger has no shared projects yet: update Ledger to 0.46.0 or later");
		const { rows } = await q(`SELECT id, customer_id, name, notes, status FROM ${T("projects")} WHERE ledger_project_id IS NULL ORDER BY id`);
		let moved = 0;
		const failed = [];
		for (const r of rows) {
			try {
				const lp = await ledgerProjectFor(r.customer_id, r.name, r.notes);
				if (!lp) {
					failed.push(`${r.name}: its customer isn't in Ledger's customers yet (Customers tab)`);
					continue;
				}
				if (lp.status !== r.status || lp.notes !== r.notes) await ctx.projects.update(lp.id, { status: r.status, notes: r.notes });
				const u = await q(`UPDATE ${T("projects")} SET ledger_project_id = $2 WHERE id = $1 AND ledger_project_id IS NULL AND NOT EXISTS (SELECT 1 FROM ${T("projects")} WHERE ledger_project_id = $2)`, [r.id, String(lp.id)]);
				if (u.rowCount) moved++;
				else failed.push(`${r.name}: another project here already stands for it`);
			} catch (e) {
				failed.push(`${r.name}: ${e?.message ?? e}`);
			}
		}
		return { moved, failed };
	});

	ctx.route("GET", "/projects", async (req) => {
		await followSafely();
		const customer = req.query.get("customer_id") ?? "";
		if (customer && !isId(customer)) throw bad("customer_id is not valid");
		const status = req.query.get("status") ?? "";
		if (status && !["active", "closed"].includes(status)) throw bad("status must be active or closed");
		const search = (req.query.get("q") ?? "").trim();
		const { rows } = await q(
			`${SELECT}
			  WHERE ($1 = '' OR p.customer_id = nullif($1, '')::bigint)
			    AND ($2 = '' OR p.status = $2)
			    AND ($3 = '' OR p.name ILIKE $4 OR c.name ILIKE $4)
			  ORDER BY p.status, lower(c.name), lower(p.name), p.id
			  LIMIT 1000`,
			[customer, status, search, h.like(search)],
		);
		const unlinked = ctx.projects ? (await q(`SELECT count(*)::int AS n FROM ${T("projects")} WHERE ledger_project_id IS NULL`)).rows[0].n : 0;
		return { data: rows, shared_projects: Boolean(ctx.projects), unlinked };
	});

	ctx.route("POST", "/projects", async (req) => {
		const o = body(req);
		if (!isId(o.customer_id)) throw bad("customer_id is required");
		const { rows } = await q(`SELECT id, archived FROM ${CUSTOMERS} c WHERE id = $1`, [String(o.customer_id)]);
		if (!rows[0]) throw bad("customer_id: there is no such customer");
		if (rows[0].archived) throw bad("customer_id: this customer is archived");
		const p = input(o, false);
		// On a Ledger with shared projects it goes to Ledger's Projects too, for every module.
		if (ctx.projects) {
			const { rows: same } = await q(`SELECT 1 FROM ${T("projects")} WHERE customer_id = $1 AND lower(name) = lower($2)`, [String(o.customer_id), p.name]);
			if (same.length) nameTaken({ code: "23505" });
		}
		const lp = ctx.projects ? await ledgerProjectFor(o.customer_id, p.name, p.notes) : null;
		const r = await q(
			`INSERT INTO ${T("projects")} (customer_id, name, notes, created_by, ledger_project_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
			[String(o.customer_id), p.name, p.notes, req.user.username, lp ? String(lp.id) : null],
		).catch(nameTaken);
		return ctx.response(201, await getProject(r.rows[0].id));
	});

	ctx.route("GET", "/projects/:id", async (req) => {
		const pid = id(req, "id", "project");
		await followSafely();
		const p = await getProject(pid);
		const docs = await q(
			`SELECT id, kind, number, status, issue_date::text, due_date::text, currency, total_cents, paid_cents,
			        d.status = 'open' AND d.paid_by_tag AS paid_by_tag
			   FROM ${T("documents")} d WHERE project_id = $1 ORDER BY issue_date DESC, id DESC`,
			[String(p.id)],
		);
		// The customer's unbilled costs that are this project's, or no project's yet.
		const costs = [];
		const problems = [];
		for (const cur of CURRENCIES) {
			const r = await billable.forCustomer(String(p.customer_id), cur);
			problems.push(...r.problems);
			for (const it of r.items) if (!it.credit && (it.project_id === null || String(it.project_id) === String(p.id))) costs.push({ ...it, currency: cur });
		}
		return { ...p, documents: docs.rows, costs, problems: [...new Set(problems)] };
	});

	ctx.route("PUT", "/projects/:id", async (req) => {
		const pid = id(req, "id", "project");
		const cur = await getProject(pid);
		const p = input(body(req), true);
		const cols = Object.keys(p);
		// Standing for one in Ledger's Projects: the change is made there, for every module.
		if (cols.length && ctx.projects && cur.ledger_project_id !== null) {
			const { rows: same } = "name" in p ? await q(`SELECT 1 FROM ${T("projects")} WHERE customer_id = $1 AND lower(name) = lower($2) AND id <> $3`, [String(cur.customer_id), p.name, pid]) : { rows: [] };
			if (same.length) nameTaken({ code: "23505" });
			await ctx.projects.update(Number(cur.ledger_project_id), p).catch((e) => {
				if (e?.status === 404) return; // gone from Ledger's list for now: changed here only
				if (e?.status === 409) nameTaken({ code: "23505" });
				throw e;
			});
		}
		if (cols.length) {
			await q(`UPDATE ${T("projects")} SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1`, [pid, ...Object.values(p)]).catch(nameTaken);
		}
		return getProject(pid);
	});

	// Only a project nothing belongs to yet; close it otherwise (root can delete any).
	ctx.route("DELETE", "/projects/:id", async (req) => {
		const pid = id(req, "id", "project");
		const p = await getProject(pid);
		if (p.document_count > 0) throw conflict("this project has invoices, quotes or estimates; close it instead");
		if (ctx.projects && p.ledger_project_id !== null) throw conflict("this project is in Ledger's Projects, shared by every module; close it instead");
		await q(
			`WITH c AS (DELETE FROM ${T("project_costs")} WHERE project_id = $1)
			 DELETE FROM ${T("projects")} WHERE id = $1`,
			[pid],
		);
	});

	// Assigns billable costs (Ledger journal lines) to the project, or takes them off.
	ctx.route("PUT", "/projects/:id/costs", async (req) => {
		const pid = id(req, "id", "project");
		const p = await getProject(pid);
		const o = body(req);
		if (!Array.isArray(o.line_ids) || o.line_ids.length === 0 || o.line_ids.length > 500 || !o.line_ids.every(isId)) throw bad("line_ids must list the billable costs");
		if (typeof o.assigned !== "boolean") throw bad("assigned must be true or false");
		const ids = [...new Set(o.line_ids.map(String))];
		if (!o.assigned) {
			await q(`DELETE FROM ${T("project_costs")} WHERE project_id = $1 AND ledger_line_id = ANY($2::bigint[])`, [pid, ids]);
			return getProject(pid);
		}
		if (p.status !== "active") throw conflict("this project is closed");
		const open = new Map();
		for (const cur of CURRENCIES) for (const it of (await billable.forCustomer(String(p.customer_id), cur)).items) if (!it.credit) open.set(String(it.line_id), it);
		const missing = ids.filter((x) => !open.has(x));
		if (missing.length) throw conflict(`${missing.length} of these costs aren't unbilled costs of ${p.customer_name} any more; reload`);
		const other = ids.filter((x) => open.get(x).project_id !== null && String(open.get(x).project_id) !== String(pid));
		if (other.length) throw conflict(`${other.length} of these costs belong to another project; take them off it first`);
		await q(
			`INSERT INTO ${T("project_costs")} (ledger_line_id, project_id, assigned_by)
			 SELECT x, $1, $3 FROM unnest($2::bigint[]) x
			 ON CONFLICT (ledger_line_id) DO NOTHING`,
			[pid, ids, req.user.username],
		);
		return getProject(pid);
	});

	return { getProject };
}
