-- wallet_db.sql : the schema for this database.
-- Why BIGINT: a wallet can receive far more than one transfer may carry.
CREATE TABLE wallets (
    wallet_id      TEXT    PRIMARY KEY,
    customer_id    TEXT    NOT NULL,
    balance_cents  BIGINT  NOT NULL
);
-- Why this key: one request_key of a sending wallet moves money once.
CREATE TABLE transfers (
    from_wallet_id  TEXT     NOT NULL,
    request_key     TEXT     NOT NULL,
    transfer_id     TEXT     NOT NULL,
    to_wallet_id    TEXT     NOT NULL,
    amount_cents    INTEGER  NOT NULL,
    PRIMARY KEY (from_wallet_id, request_key)
);
