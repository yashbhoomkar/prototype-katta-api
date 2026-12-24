-- door_rows.cql : the tables. Sizes are set on the canvas.
-- Why this key: one group has one rule at a door.
CREATE TABLE rules (
    door_id text, grp text, from_hour int, to_hour int,
    PRIMARY KEY ((door_id), grp)
);
CREATE TABLE cards (
    card_id text PRIMARY KEY, grp text, blocked boolean
);
-- Why door and day as the partition: the security desk reads exactly that, and no door grows without end in one place.
CREATE TABLE tries (
    door_id text, day bigint, try_key text, card_id text, minute int, opened boolean,
    PRIMARY KEY ((door_id, day), try_key)
);
