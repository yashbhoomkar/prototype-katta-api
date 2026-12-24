-- comment_db.sql : the schema for this database.
-- Why a row for each show: its number is raised under a lock, so comments appear in the order of their numbers.
CREATE TABLE shows (
    show_id  TEXT    PRIMARY KEY,
    last     BIGINT  NOT NULL
);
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
