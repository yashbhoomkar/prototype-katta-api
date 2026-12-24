-- groupcart_db.sql : the schema for this database.
-- Why a row for each cart: it holds the owner and the lock, and adding and locking take turns on it.
CREATE TABLE carts (
    cart_id  TEXT     PRIMARY KEY,
    owner    TEXT     NOT NULL,
    locked   BOOLEAN  NOT NULL
);
-- Why a number that only grows: it is the order in which the items were added.
CREATE TABLE items (
    item_id     BIGSERIAL  PRIMARY KEY,
    cart_id     TEXT       NOT NULL,
    item_key    TEXT       NOT NULL,
    person      TEXT       NOT NULL,
    product_id  TEXT       NOT NULL,
    -- Why: it finds the items of one cart, and one item_key adds one item.
    UNIQUE (cart_id, item_key)
);
