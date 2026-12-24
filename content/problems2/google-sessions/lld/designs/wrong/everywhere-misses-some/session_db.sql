-- session_db.sql : the schema for this database.
-- Why the token is the key: every check looks a session up by it.
CREATE TABLE sessions (
    token      TEXT     PRIMARY KEY,
    person_id  TEXT     NOT NULL,
    device     TEXT     NOT NULL,
    used_at    BIGINT   NOT NULL,
    ended      BOOLEAN  NOT NULL
);
-- Why this index: signing out everywhere finds all sessions of one person.
CREATE INDEX sessions_by_person ON sessions (person_id);
