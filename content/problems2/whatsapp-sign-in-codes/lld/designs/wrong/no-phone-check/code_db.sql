-- code_db.sql : the schema for this database.
-- Why a row for each phone: asking for a code locks it, so the count of 3 is checked by one request at a time.
CREATE TABLE phones (
    phone  TEXT  PRIMARY KEY
);
-- Why seq: it gives the texts their order, which the clocks of many servers cannot.
CREATE TABLE codes (
    seq         BIGSERIAL         PRIMARY KEY,
    request_id  TEXT              NOT NULL UNIQUE,
    phone       TEXT              NOT NULL,
    code        TEXT              NOT NULL,
    sent_at     DOUBLE PRECISION  NOT NULL,
    tries       INTEGER           NOT NULL,
    used        BOOLEAN           NOT NULL
);
-- Why: the codes of one phone in the last 10 minutes are counted and listed.
CREATE INDEX codes_phone ON codes (phone, sent_at);
