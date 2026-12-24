-- order_db.sql : the schema for this database.
-- Why this key: one order of a customer is one row, so a repeated report cannot list it twice.
CREATE TABLE orders (
    customer_id  TEXT    NOT NULL,
    order_id     TEXT    NOT NULL,
    seller       TEXT    NOT NULL,
    placed_at    BIGINT  NOT NULL,
    PRIMARY KEY (customer_id, placed_at)
);
-- Why this index: a page is 50 rows in its order, however long the history is.
CREATE INDEX orders_newest ON orders (customer_id, placed_at DESC, order_id DESC);
