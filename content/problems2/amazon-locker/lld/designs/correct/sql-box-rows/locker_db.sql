-- locker_db.sql : the schema for this database.
-- Why a row of its own: a locker is known even if it has no box.
CREATE TABLE lockers (
    locker_id  TEXT  PRIMARY KEY
);
-- Why the two unique keys: in one locker an order holds one box, and no two boxes have the same code.
-- Empty boxes have no order and no code, and empty values never clash.
CREATE TABLE boxes (
    locker_id  TEXT     NOT NULL,
    box_no     INTEGER  NOT NULL,
    size       TEXT     NOT NULL,
    order_id   TEXT,
    code       TEXT,
    PRIMARY KEY (locker_id, box_no),
    UNIQUE (locker_id, order_id),
    UNIQUE (locker_id, code)
);
