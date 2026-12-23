-- links_db.sql : the schema for this database.
-- Why the code is the primary key: it makes the code unique (one winner per alias) and indexes the open's lookup.
CREATE TABLE links (
    code        VARCHAR(16)   PRIMARY KEY,
    url         VARCHAR(2048) NOT NULL,
    -- NULL means the link never expires.
    expires_at  TIMESTAMPTZ,
    -- Why: a code the service picked is never given to two links, so only a row with picked FALSE (an alias) may be
    -- taken over once it expired.
    picked      BOOLEAN       NOT NULL DEFAULT FALSE
);
-- One row for each batch of clicks, with how often each code was opened in it.
-- Why keyed by a message's id: the same batch handed over again is then not counted again.
CREATE TABLE click_batches (
    batch   VARCHAR(64)  PRIMARY KEY,
    counts  TEXT         NOT NULL
);
