-- views_db.sql : the schema for this database.
-- Why a row for each person: a change locks it; it also keeps the time up to which a clear dropped the views.
CREATE TABLE people (
    person_id  TEXT    PRIMARY KEY,
    cleared    BIGINT  NOT NULL DEFAULT -1
);
-- Why this key: a product is in the list once.
CREATE TABLE views (
    person_id   TEXT    NOT NULL,
    product_id  TEXT    NOT NULL,
    seen_at     BIGINT  NOT NULL,
    PRIMARY KEY (person_id, product_id)
);
-- Why this index: the list is read in this order.
CREATE INDEX views_newest ON views (person_id, seen_at DESC, product_id);
