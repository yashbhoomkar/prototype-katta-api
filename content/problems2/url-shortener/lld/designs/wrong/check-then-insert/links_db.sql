-- links_db.sql : the schema for this database.
-- WRONG (calibration): the code has an index but no unique rule, so the database cannot refuse a second link.
CREATE TABLE links (
    code        VARCHAR(16)   NOT NULL,
    url         VARCHAR(2048) NOT NULL,
    expires_at  TIMESTAMPTZ
);
CREATE INDEX links_code_idx ON links (code);
