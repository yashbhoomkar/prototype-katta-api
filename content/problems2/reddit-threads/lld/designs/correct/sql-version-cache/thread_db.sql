-- thread_db.sql : the schema for this database.
-- Why a row for each post: its version counts the changes; a kept thread is named by it.
CREATE TABLE posts (
    post_id  TEXT    PRIMARY KEY,
    version  BIGINT  NOT NULL
);
CREATE TABLE comments (
    comment_id   TEXT    PRIMARY KEY,
    post_id      TEXT    NOT NULL,
    comment_key  TEXT    NOT NULL,
    parent_id    TEXT,
    -- Why the version that added it: it orders the comments of one parent, which server clocks cannot.
    seq          BIGINT  NOT NULL,
    level        INTEGER NOT NULL,
    body         TEXT    NOT NULL
);
-- Why this index: all comments of a post are read together, oldest first.
CREATE INDEX comments_of_post ON comments (post_id, seq);
