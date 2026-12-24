-- thread_db.sql : the schema for this database.
CREATE TABLE comments (
    -- Why a number that only grows: it orders the comments of one parent, which server clocks cannot.
    seq          BIGSERIAL  PRIMARY KEY,
    comment_id   TEXT       UNIQUE,
    post_id      TEXT       NOT NULL,
    comment_key  TEXT       NOT NULL,
    parent_id    TEXT,
    -- Why the numbers from the top down to this one: text order of the paths is thread order.
    path         TEXT       NOT NULL,
    level        INTEGER    NOT NULL,
    body         TEXT       NOT NULL,
    -- Why: one key of a post makes one comment, also when two sends arrive together.
    UNIQUE (post_id, comment_key)
);
-- Why this index: a thread is read in order straight from it.
CREATE INDEX comments_thread ON comments (post_id, path);
