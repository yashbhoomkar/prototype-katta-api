-- orders_db.sql : the schema for this database.
CREATE TABLE orders (
    order_id        TEXT PRIMARY KEY,
    -- Why unique: one key makes one order, even when two requests arrive together.
    idempotency_key TEXT NOT NULL UNIQUE,
    customer_id     TEXT NOT NULL,
    restaurant_id   TEXT NOT NULL
);
-- The steps after "placed", one row each. Why this primary key: a step can be written only once, and the rows of one
-- order lie together, in order.
CREATE TABLE order_steps (
    order_id TEXT     NOT NULL,
    seq      SMALLINT NOT NULL,
    PRIMARY KEY (order_id, seq)
);
