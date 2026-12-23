-- poll_db.sql : the schema for this database.
CREATE TABLE polls (
    poll_id   TEXT              PRIMARY KEY,
    question  TEXT              NOT NULL,
    options   TEXT              NOT NULL,
    closes    DOUBLE PRECISION  NOT NULL
);
-- Why this key: one person has one vote in each poll, whichever server takes it.
CREATE TABLE votes (
    poll_id    TEXT  NOT NULL,
    person_id  TEXT  NOT NULL,
    number     INT   NOT NULL,
    PRIMARY KEY (poll_id, person_id)
);
-- Why parts: votes of one poll then do not all wait for one row.
CREATE TABLE counts (
    poll_id  TEXT    NOT NULL,
    number   INT     NOT NULL,
    part     INT     NOT NULL,
    n        BIGINT  NOT NULL,
    PRIMARY KEY (poll_id, number, part)
);
