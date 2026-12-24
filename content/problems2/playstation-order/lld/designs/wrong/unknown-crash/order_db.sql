-- order_db.sql : the schema for this database.
-- Why unique on request_key: one press makes one order, also when the request arrives twice at once.
CREATE TABLE orders (
    order_id     TEXT  PRIMARY KEY,
    request_key  TEXT  NOT NULL UNIQUE,
    customer_id  TEXT  NOT NULL,
    store_id     TEXT  NOT NULL,
    product_ids  TEXT  NOT NULL
);
