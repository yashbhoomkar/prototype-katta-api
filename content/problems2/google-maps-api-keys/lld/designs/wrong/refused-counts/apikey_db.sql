-- apikey_db.sql : the schema for this database.
-- Why a row for each key: every use reads its limit and whether it was revoked.
CREATE TABLE api_keys (
    api_key      TEXT     PRIMARY KEY,
    partner      TEXT     NOT NULL,
    daily_limit  BIGINT   NOT NULL,
    revoked      BOOLEAN  NOT NULL
);
-- Why this key: one count for each key and day, apart from the key so that revoking keeps it.
CREATE TABLE uses (
    api_key  TEXT    NOT NULL,
    day      TEXT    NOT NULL,
    used     BIGINT  NOT NULL,
    PRIMARY KEY (api_key, day)
);
