-- Interac e-Transfers read from Ledger's Gmail connection (Sales 0.25.0).
-- New tables only: invoices, their totals and their payments are unchanged.

-- Every e-Transfer notification looked at, imported or not, so no message is
-- read (or imported) twice. Skipped ones say why: failed authentication, not
-- from payments.interac.ca, a transfer you sent, not deposited automatically.
CREATE TABLE etransfer_mail (
    gmail_message_id text        PRIMARY KEY CHECK (length(gmail_message_id) BETWEEN 1 AND 200),
    received_at      timestamptz,
    outcome          text        NOT NULL CHECK (outcome IN ('imported', 'skipped', 'outgoing')),
    reason           text        NOT NULL DEFAULT '',
    subject          text        NOT NULL DEFAULT '',
    from_address     text        NOT NULL DEFAULT '',
    checked_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX etransfer_mail_checked_idx ON etransfer_mail (outcome, checked_at DESC);

-- A customer payment received by e-Transfer, not yet applied (or only partly)
-- to invoices. Applying it records ordinary Sales payments on the invoices
-- (payment_ids); what is applied is the sum of those payments, so a payment
-- removed from an invoice puts that much back here to match again.
--   open: to match (or partly applied); applying: being applied right now;
--   dismissed: a person said it isn't a customer payment.
CREATE TABLE etransfers (
    id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    gmail_message_id text        NOT NULL UNIQUE REFERENCES etransfer_mail (gmail_message_id),
    received_at      timestamptz NOT NULL,
    payment_date     date        NOT NULL,
    amount_cents     bigint      NOT NULL CHECK (amount_cents > 0),
    currency         text        NOT NULL CHECK (currency IN ('CAD', 'USD')),
    sender_name      text        NOT NULL CHECK (length(sender_name) BETWEEN 1 AND 200),
    sender_key       text        NOT NULL,
    reference        text        NOT NULL DEFAULT '',
    message          text        NOT NULL DEFAULT '',
    -- Set when a person confirms who it is from.
    customer_id      bigint      REFERENCES customers (id) ON DELETE SET NULL,
    status           text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applying', 'dismissed')),
    payment_ids      bigint[]    NOT NULL DEFAULT '{}',
    decided_by       text,
    decided_at       timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX etransfers_status_idx ON etransfers (status, payment_date);
CREATE INDEX etransfers_sender_idx ON etransfers (sender_key);

-- The customer a sender's name (as the bank gives it) belongs to, remembered
-- once a person confirms it, since it often differs from the customer's name.
CREATE TABLE etransfer_senders (
    sender_key   text        PRIMARY KEY CHECK (length(sender_key) BETWEEN 1 AND 200),
    sender_name  text        NOT NULL,
    customer_id  bigint      NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    confirmed_by text        NOT NULL,
    confirmed_at timestamptz NOT NULL DEFAULT now()
);

-- When mail was last searched, and what that found. running_since keeps two
-- checks (the schedule and the button) from running at once.
CREATE TABLE etransfer_checks (
    id              int         PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    last_checked_at timestamptz,
    searched_from   timestamptz,
    found           int         NOT NULL DEFAULT 0,
    imported        int         NOT NULL DEFAULT 0,
    skipped         int         NOT NULL DEFAULT 0,
    error           text        NOT NULL DEFAULT '',
    running_since   timestamptz
);
INSERT INTO etransfer_checks (id) VALUES (1);
