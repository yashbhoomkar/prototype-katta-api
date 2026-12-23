-- code_db.sql : the schema for this database.
-- Why one row for each delivery: the code, the count and the state are always used together.
CREATE TABLE deliveries (
    delivery_id  TEXT     PRIMARY KEY,
    order_id     TEXT     NOT NULL,
    code         TEXT     NOT NULL,
    tries        INTEGER  NOT NULL DEFAULT 0,
    delivered    BOOLEAN  NOT NULL DEFAULT FALSE
);
