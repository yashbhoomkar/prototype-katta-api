-- orders_db.sql : the schema for this database.
CREATE TABLE orders (
    order_id        TEXT      PRIMARY KEY,
    -- Why unique: one key makes one order, even when two requests arrive together.
    idempotency_key TEXT      NOT NULL,
    customer_id     TEXT      NOT NULL,
    restaurant_id   TEXT      NOT NULL,
    -- Why only the step number: steps are taken one at a time, so it also says which statuses the order has had.
    seq             SMALLINT  NOT NULL DEFAULT 1
);
CREATE INDEX orders_key ON orders (idempotency_key);
