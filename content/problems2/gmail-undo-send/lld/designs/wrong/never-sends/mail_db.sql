-- mail_db.sql : the schema for this database.
CREATE TABLE mails (
    -- Why made from sender, receiver and mail_key: a repeat then meets the same row, whichever server takes it.
    mail_id    TEXT             PRIMARY KEY,
    sender     TEXT             NOT NULL,
    recipient  TEXT             NOT NULL,
    body       TEXT             NOT NULL,
    -- Why the time the wait ends and not a status: nothing has to wake up to deliver the mail.
    due        DOUBLE PRECISION NOT NULL,
    undone     BOOLEAN          NOT NULL DEFAULT FALSE
);
-- Why this index: an inbox is read in the order the waits ended.
CREATE INDEX mails_inbox ON mails (recipient, due);
