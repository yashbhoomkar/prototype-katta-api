-- cart_db.sql : the schema for this database.
-- Why a row for each customer: a change locks it, so two devices of one customer take turns.
CREATE TABLE carts (
    customer_id  TEXT  PRIMARY KEY
);
-- Why this key: it finds one product of a cart, and all products of a cart in order.
CREATE TABLE items (
    customer_id  TEXT     NOT NULL,
    product_id   TEXT     NOT NULL,
    count        INTEGER  NOT NULL,
    PRIMARY KEY (customer_id, product_id)
);
