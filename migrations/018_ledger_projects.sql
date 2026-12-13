-- Ledger's shared projects (Ledger 0.46.0, ctx.projects): Ledger keeps one list of
-- projects for every module (its Projects page). A project here stands for one
-- there; its name, notes and open or closed come from there, kept in step both
-- ways. What only Sales knows (its invoices, quotes and costs) stays here.
-- Projects made before are moved there when a person asks (Projects tab).
ALTER TABLE projects ADD COLUMN ledger_project_id bigint;
COMMENT ON COLUMN projects.ledger_project_id IS 'The project in Ledger''s shared Projects list this one stands for (null: Sales only)';
CREATE UNIQUE INDEX projects_ledger_project_idx ON projects (ledger_project_id) WHERE ledger_project_id IS NOT NULL;
