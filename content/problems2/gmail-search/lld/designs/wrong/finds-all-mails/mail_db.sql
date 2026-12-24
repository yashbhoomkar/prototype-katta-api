-- mail_db.sql : the schema for this database.
CREATE TABLE mails (
    mail_id  TEXT  PRIMARY KEY,
    owner    TEXT  NOT NULL,
    words    TEXT  NOT NULL,
    body     TEXT  NOT NULL,
    sent_on  TEXT  NOT NULL
);
-- Why: a search reads one person's mails, newest first.
CREATE INDEX mails_of_owner ON mails (owner, sent_on, mail_id);
