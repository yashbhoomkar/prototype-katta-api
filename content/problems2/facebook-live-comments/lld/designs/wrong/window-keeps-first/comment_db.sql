-- comment_db.sql : the schema for this database.
-- Why this key: a page is the next numbers of one show.
CREATE TABLE comments (
    show_id      TEXT    NOT NULL,
    n            BIGINT  NOT NULL,
    comment_key  TEXT    NOT NULL,
    comment_id   TEXT    NOT NULL,
    person       TEXT    NOT NULL,
    body         TEXT    NOT NULL,
    PRIMARY KEY (show_id, n)
);
-- Why unique: one comment_key is one comment of a show.
CREATE UNIQUE INDEX comments_key ON comments (show_id, comment_key);
