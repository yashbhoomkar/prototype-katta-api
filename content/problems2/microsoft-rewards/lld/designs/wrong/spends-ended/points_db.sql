-- points_db.sql : the schema for this database.
-- Why a row for each customer: a write locks it, so purchases and spendings of one customer take turns.
CREATE TABLE customers (
    customer_id  TEXT  PRIMARY KEY
);
-- Why this key: one purchase counts once, and all purchases of a customer are found together.
CREATE TABLE lots (
    customer_id  TEXT     NOT NULL,
    purchase_id  TEXT     NOT NULL,
    earned_on    TEXT     NOT NULL,
    left_points  INTEGER  NOT NULL,
    PRIMARY KEY (customer_id, purchase_id)
);
-- Why this key: one spend_key spends once; the day is what a repeat answers for.
CREATE TABLE spendings (
    customer_id  TEXT  NOT NULL,
    spend_key    TEXT  NOT NULL,
    spent_on     TEXT  NOT NULL,
    PRIMARY KEY (customer_id, spend_key)
);
