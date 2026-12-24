-- share_db.sql : the schema for this database.
-- Why one row for each link: the token is all an open or a revoke knows.
CREATE TABLE links (
    token    TEXT     PRIMARY KEY,
    trip_id  TEXT     NOT NULL,
    ends_at  BIGINT   NOT NULL,
    revoked  BOOLEAN  NOT NULL DEFAULT FALSE
);
