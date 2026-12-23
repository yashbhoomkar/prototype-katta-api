-- stock_db.sql : the schema for this database.
-- Why one row for a product: a sale locks it while it takes pieces.
CREATE TABLE products (
    product_id  TEXT     PRIMARY KEY,
    left_count  INTEGER  NOT NULL
);
-- Why this key: an order takes stock of a product once, and a repeat finds its first answer.
CREATE TABLE orders (
    product_id  TEXT     NOT NULL,
    order_id    TEXT     NOT NULL,
    left_after  INTEGER  NOT NULL,
    PRIMARY KEY (product_id, order_id)
);
