-- card_db.sql : the schema for this database.
-- Why left_cents is kept: a look at the card is then one row, not a sum of all its spendings.
CREATE TABLE cards (
    card_code   TEXT     PRIMARY KEY,
    cents       INTEGER  NOT NULL,
    left_cents  INTEGER  NOT NULL CHECK (left_cents >= 0)
);
-- Why this key: an order can spend once on a card; left_after is what a repeat answers.
CREATE TABLE spendings (
    card_code   TEXT     NOT NULL,
    order_id    TEXT     NOT NULL,
    cents       INTEGER  NOT NULL,
    left_after  INTEGER  NOT NULL,
    PRIMARY KEY (card_code, order_id)
);
