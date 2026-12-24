-- renew_db.sql : the schema for this database.
CREATE TABLE members (
    member_id   TEXT  PRIMARY KEY,
    paid_until  TEXT  NOT NULL,
    anchor      INT   NOT NULL,
    cancelled   INT   NOT NULL
);
-- Why this index: the worker asks for the due members of one day and start day.
CREATE INDEX members_due ON members (paid_until, anchor, cancelled);
CREATE TABLE runs (
    day  TEXT  PRIMARY KEY
);
