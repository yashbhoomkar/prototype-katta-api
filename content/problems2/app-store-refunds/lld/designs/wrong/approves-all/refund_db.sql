-- refund_db.sql : the schema for this database.
-- Why unique on the purchase: a purchase has one request, also when two arrive at once.
CREATE TABLE refunds (
    refund_id    TEXT     PRIMARY KEY,
    purchase_id  TEXT     NOT NULL UNIQUE,
    cents        INTEGER  NOT NULL,
    reason       TEXT     NOT NULL,
    status       TEXT     NOT NULL,
    agent        TEXT
);
