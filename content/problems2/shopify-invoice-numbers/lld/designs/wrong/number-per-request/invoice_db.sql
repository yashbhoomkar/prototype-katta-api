-- invoice_db.sql : the schema for this database.
-- Why a row for each shop: it holds the last number, and locking it makes the invoices of one shop take turns.
CREATE TABLE shops (
    shop_id      TEXT     PRIMARY KEY,
    last_number  INTEGER  NOT NULL
);
CREATE TABLE invoices (
    shop_id   TEXT     NOT NULL,
    number    INTEGER  NOT NULL,
    order_id  TEXT     NOT NULL,
    cents     INTEGER  NOT NULL,
    PRIMARY KEY (shop_id, number),
    -- Why unique: it finds the earlier invoice of an order, and an order cannot get two.
    UNIQUE (shop_id, number, order_id)
);
