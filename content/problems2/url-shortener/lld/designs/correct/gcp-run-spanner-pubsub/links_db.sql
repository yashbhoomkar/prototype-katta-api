-- links_db.sql -- the tables of the Spanner database. Regional Spanner keeps copies in three zones.
-- Why the code as the primary key: every read and write names one code, and a taken one is refused.
CREATE TABLE links (
    code       TEXT PRIMARY KEY,
    url        TEXT NOT NULL,
    expires_at TIMESTAMPTZ,
    picked     BOOLEAN NOT NULL DEFAULT FALSE
);
