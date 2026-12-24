-- auction_db.sql : the schema for this database.
-- Why the highest bid on the auction's row: one update can then compare and replace it in one step.
CREATE TABLE auctions (
    auction_id    TEXT              PRIMARY KEY,
    title         TEXT              NOT NULL,
    start_cents   BIGINT            NOT NULL,
    ends_at       DOUBLE PRECISION  NOT NULL,
    highest_cents BIGINT            NOT NULL,
    highest_by    TEXT
);
-- Why a row for every accepted bid: an accepted bid is never lost, also after a higher one.
CREATE TABLE bids (
    bid_id        TEXT    PRIMARY KEY,
    auction_id    TEXT    NOT NULL,
    buyer_id      TEXT    NOT NULL,
    amount_cents  BIGINT  NOT NULL
);
