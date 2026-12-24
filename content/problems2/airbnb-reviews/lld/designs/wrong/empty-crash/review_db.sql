-- review_db.sql : the schema for this database.
-- Why a row for each home: the average is read far more often than a review is written, so sum and count are kept.
CREATE TABLE homes (
    home_id  TEXT     PRIMARY KEY,
    total    INTEGER  NOT NULL,
    n        INTEGER  NOT NULL,
    -- Why a number that only grows: it orders the reviews of a home, which the clocks of many servers cannot.
    seq      BIGINT   NOT NULL
);
-- Why this key: one guest has one review for each home.
CREATE TABLE reviews (
    home_id   TEXT     NOT NULL,
    guest_id  TEXT     NOT NULL,
    stars     INTEGER  NOT NULL,
    words     TEXT     NOT NULL,
    at        BIGINT   NOT NULL,
    PRIMARY KEY (home_id, guest_id)
);
-- Why this index: a page is 20 rows in the order of the index, however many reviews the home has.
CREATE INDEX reviews_newest ON reviews (home_id, at DESC);
