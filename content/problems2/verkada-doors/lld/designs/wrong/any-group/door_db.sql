-- door_db.sql : the schema for this database.
-- Why this key: one group has one rule at a door.
CREATE TABLE rules (
    door_id    TEXT  NOT NULL,
    grp        TEXT  NOT NULL,
    from_hour  INT   NOT NULL,
    to_hour    INT   NOT NULL,
    PRIMARY KEY (door_id, grp)
);
-- Why keyed by card: every touch of a card starts with this lookup.
CREATE TABLE cards (
    card_id  TEXT     PRIMARY KEY,
    grp      TEXT     NOT NULL,
    blocked  BOOLEAN  NOT NULL
);
-- Why this key: one door's day is read together, and a try_key sent again cannot add a second line.
CREATE TABLE tries (
    door_id  TEXT     NOT NULL,
    day      BIGINT   NOT NULL,
    try_key  TEXT     NOT NULL,
    card_id  TEXT     NOT NULL,
    minute   INT      NOT NULL,
    opened   BOOLEAN  NOT NULL,
    PRIMARY KEY (door_id, day, try_key)
);
