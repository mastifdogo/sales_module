-- Emails of an invoice, quote or estimate to send later (0.24.0). At most one
-- waits per document. to/cc/subject/message NULL: the customer's addresses and
-- the document settings' text as they are when it goes out.
--   pending → sending → sent, or failed (error says why); cancelled by a person.
-- A row left in "sending" (the server stopped mid-send) is marked failed at
-- startup rather than sent twice.
CREATE TABLE scheduled_sends (
    id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    document_id  bigint      NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
    send_at      timestamptz NOT NULL,
    to_emails    text,
    cc_emails    text,
    subject      text,
    message      text,
    status       text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
    error        text        NOT NULL DEFAULT '',
    scheduled_by text        NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    finished_at  timestamptz
);
CREATE UNIQUE INDEX scheduled_sends_one_waiting ON scheduled_sends (document_id) WHERE status IN ('pending', 'sending');
CREATE INDEX scheduled_sends_due_idx ON scheduled_sends (send_at) WHERE status = 'pending';
CREATE INDEX scheduled_sends_document_idx ON scheduled_sends (document_id);
