-- coupon_db.sql : the schema for this database.
-- Why used on the coupon: one conditional update keeps it at or below max_uses.
CREATE TABLE coupons (
    code      TEXT             PRIMARY KEY,
    max_uses  INTEGER          NOT NULL,
    used      INTEGER          NOT NULL,
    ends_at   DOUBLE PRECISION NOT NULL
);
-- Why this key: one customer uses one coupon once.
CREATE TABLE uses (
    code         TEXT  NOT NULL,
    customer_id  TEXT  NOT NULL,
    order_id     TEXT  NOT NULL,
    PRIMARY KEY (code, customer_id)
);
