-- deal_db.sql : the schema for this database.
-- Why taken on the item: it counts holds that are held or bought, so one update keeps them at or below the stock.
CREATE TABLE items (
    item_id  TEXT     PRIMARY KEY,
    title    TEXT     NOT NULL,
    stock    INTEGER  NOT NULL,
    taken    INTEGER  NOT NULL
);
-- Why the state: held until paid; ended once its place was given back.
CREATE TABLE holds (
    hold_id  TEXT             PRIMARY KEY,
    item_id  TEXT             NOT NULL,
    state    TEXT             NOT NULL,
    ends_at  DOUBLE PRECISION NOT NULL
);
-- Why: finds the ended holds of one item without reading the others.
CREATE INDEX holds_by_end ON holds (item_id, state, ends_at);
-- Why this key: one row for each customer and item, so two requests of one customer take turns.
CREATE TABLE customer_holds (
    item_id      TEXT  NOT NULL,
    customer_id  TEXT  NOT NULL,
    hold_id      TEXT  NOT NULL,
    PRIMARY KEY (item_id, customer_id)
);
