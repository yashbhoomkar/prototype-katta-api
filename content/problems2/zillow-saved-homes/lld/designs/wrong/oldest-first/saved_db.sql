-- saved_db.sql : the schema for this database.
-- Why a row for each person: a save locks it, so two devices of one person take turns.
CREATE TABLE people (
    person_id  TEXT  PRIMARY KEY
);
-- Why a serial key: a later save gets a larger number, which is the order "newest first" needs.
CREATE TABLE saved (
    seq        BIGSERIAL  PRIMARY KEY,
    person_id  TEXT       NOT NULL,
    home_id    TEXT       NOT NULL,
    UNIQUE (person_id, home_id)
);
-- Why this index: it gives one person's homes already in order.
CREATE INDEX saved_by_person ON saved (person_id, seq);
