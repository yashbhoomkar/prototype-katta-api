-- swipe_db.sql : the schema for this database.
-- Why one row for both halves: the two swipes then meet on one lock. low is the smaller of the two ids.
CREATE TABLE pairs (
    low         TEXT  NOT NULL,
    high        TEXT  NOT NULL,
    low_yes     BOOLEAN,
    high_yes    BOOLEAN,
    matched_by  TEXT,
    PRIMARY KEY (low, high)
);
-- Why a row for each side: a person's list is one range of the key.
CREATE TABLE matches (
    person_id  TEXT  NOT NULL,
    other_id   TEXT  NOT NULL,
    PRIMARY KEY (person_id, other_id)
);
