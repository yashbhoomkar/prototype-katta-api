-- numbers_db.sql : the schema for this database.
-- Why a row for each store and day: it is locked while a number is given.
CREATE TABLE counters (
    store_id  TEXT     NOT NULL,
    day       TEXT     NOT NULL,
    last      INTEGER  NOT NULL,
    PRIMARY KEY (store_id, day)
);
-- Why this key: a visit that asks again is found by it.
CREATE TABLE visits (
    store_id  TEXT     NOT NULL,
    day       TEXT     NOT NULL,
    visit_id  TEXT     NOT NULL,
    number    INTEGER  NOT NULL,
    PRIMARY KEY (store_id, day, visit_id)
);
-- Why: the screen looks a visit up by its number, and no number may be there twice.
CREATE UNIQUE INDEX visits_by_number ON visits (store_id, day, number);
