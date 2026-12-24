-- mail_db.sql : the schema for this database.
CREATE TABLE mails (
    mail_id  TEXT     PRIMARY KEY,
    owner    TEXT     NOT NULL,
    body     TEXT     NOT NULL,
    sent_on  TEXT     NOT NULL,
    gone     BOOLEAN  NOT NULL
);
-- Why this key: the mails of one owner with one word lie together, by day.
CREATE TABLE words (
    owner    TEXT  NOT NULL,
    word     TEXT  NOT NULL,
    sent_on  TEXT  NOT NULL,
    mail_id  TEXT  NOT NULL,
    PRIMARY KEY (owner, word, sent_on, mail_id)
);
-- Why: a change removes the old words of one mail.
CREATE INDEX words_of_mail ON words (mail_id);
