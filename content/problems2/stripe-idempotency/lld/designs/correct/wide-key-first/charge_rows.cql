-- charge_rows.cql : the tables, one for each question. Sizes are set on the canvas.
-- Why the key alone: it is looked up by itself, and keys spread evenly.
CREATE TABLE idem_keys (
    idem_key text PRIMARY KEY, card text, cents int, charge_id text
);
-- Why by card, then id: the charges of one card are one read, oldest first, because an id starts with the time.
CREATE TABLE charges (
    card text, charge_id text, cents int,
    PRIMARY KEY ((card), charge_id)
);
