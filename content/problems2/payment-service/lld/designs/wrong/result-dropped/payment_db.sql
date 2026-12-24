-- payment_db.sql : the schema for this database.
-- Why request_key is unique: one key makes one payment, also when it arrives twice at once.
CREATE TABLE payments (
    payment_id      TEXT     PRIMARY KEY,
    request_key     TEXT     NOT NULL UNIQUE,
    order_id        TEXT     NOT NULL,
    amount_cents    INTEGER  NOT NULL,
    status          TEXT     NOT NULL,
    refunded_cents  INTEGER  NOT NULL,
    -- Why: the time the payment was made while its job is not sent; empty once it is. It is written with the payment,
    -- so an accepted payment cannot lose its job.
    to_send         DOUBLE PRECISION
);
-- Why: finds the few payments whose job was left behind.
CREATE INDEX payments_to_send ON payments (to_send);
-- Why this key: one request_key makes one refund of a payment.
CREATE TABLE refunds (
    payment_id    TEXT     NOT NULL,
    request_key   TEXT     NOT NULL,
    refund_id     TEXT     NOT NULL,
    amount_cents  INTEGER  NOT NULL,
    PRIMARY KEY (payment_id, request_key)
);
