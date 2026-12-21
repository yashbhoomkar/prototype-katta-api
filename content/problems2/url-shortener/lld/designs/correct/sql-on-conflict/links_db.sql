-- links_db.sql : the schema for this database.
-- Why the code is the primary key: ON CONFLICT (code) needs a unique rule on it, and the open looks links up by it.
CREATE TABLE links (
    code        VARCHAR(16)   PRIMARY KEY,
    url         VARCHAR(2048) NOT NULL,
    created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
    -- NULL means the link never expires.
    expires_at  TIMESTAMPTZ,
    -- Why: a code the service picked is never given to two links, so only a row with picked FALSE (an alias) may be
    -- taken over once it expired.
    picked      BOOLEAN       NOT NULL DEFAULT FALSE
);
-- Why a table of ids: BIGSERIAL gives one shared counter for every server copy, so picked codes never repeat.
CREATE TABLE link_ids (
    id  BIGSERIAL PRIMARY KEY
);
