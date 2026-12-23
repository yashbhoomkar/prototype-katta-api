-- orders_db.sql : the schema for this database.
CREATE TABLE orders (
    order_id        TEXT      PRIMARY KEY,
    -- Why unique: one key makes one order, even when two requests arrive together.
    idempotency_key TEXT      NOT NULL UNIQUE,
    customer_id     TEXT      NOT NULL,
    restaurant_id   TEXT      NOT NULL,
    -- Why only the step number: steps are taken one at a time, so it also says which statuses the order has had.
    seq             SMALLINT  NOT NULL DEFAULT 1
);
-- Wrong: one row added for each step, with nothing to stop the same step twice.
CREATE TABLE order_events (
    order_id TEXT     NOT NULL,
    seq      SMALLINT NOT NULL
);
CREATE INDEX order_events_order ON order_events (order_id);
