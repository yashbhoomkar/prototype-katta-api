-- bills_db.sql : the schema for this database.
-- Why the people as one text: they are always read together, in their order.
CREATE TABLE bill_groups (
    group_id  TEXT  PRIMARY KEY,
    people    TEXT  NOT NULL
);
-- Why this key: one bill_key counts once in a group.
CREATE TABLE bills (
    group_id  TEXT  NOT NULL,
    bill_key  TEXT  NOT NULL,
    bill_id   TEXT  NOT NULL,
    PRIMARY KEY (group_id, bill_key)
);
-- Why this key: it finds all lines of one group, which the balances are summed from.
CREATE TABLE bill_lines (
    group_id  TEXT     NOT NULL,
    bill_key  TEXT     NOT NULL,
    person    TEXT     NOT NULL,
    cents     INTEGER  NOT NULL,
    PRIMARY KEY (group_id, bill_key, person)
);
