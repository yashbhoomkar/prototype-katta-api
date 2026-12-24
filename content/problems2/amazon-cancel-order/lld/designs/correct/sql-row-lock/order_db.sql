-- order_db.sql : the schema for this database.
-- Why this key: every request after the first names one order.
CREATE TABLE orders (
    order_id     TEXT  PRIMARY KEY,
    customer_id  TEXT  NOT NULL,
    status       TEXT  NOT NULL
);
