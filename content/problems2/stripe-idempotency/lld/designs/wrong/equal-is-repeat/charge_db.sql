-- charge_db.sql : the schema for this database.
-- Why the key is the primary key: one key can never make two charges.
CREATE TABLE idem_keys (
    idem_key  TEXT    PRIMARY KEY,
    card      TEXT    NOT NULL,
    cents     INTEGER NOT NULL,
    charge_id TEXT    NOT NULL,
    -- Why: a key is remembered for a day, counted from here.
    made_ms   BIGINT  NOT NULL
);
-- Why apart from the keys: a charge stays after its key is forgotten.
CREATE TABLE charges (
    card      TEXT    NOT NULL,
    charge_id TEXT    NOT NULL,
    cents     INTEGER NOT NULL,
    -- Why card first: the charges of one card lie together and are already in order.
    PRIMARY KEY (card, charge_id)
);
