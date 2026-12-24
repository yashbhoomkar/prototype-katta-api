-- drive_db.sql : the schema for this database.
CREATE TABLE shares (
    file_id  TEXT NOT NULL,
    who      TEXT NOT NULL,
    -- Why: a repeated share makes no second row.
    PRIMARY KEY (file_id, who)
);
CREATE TABLE members (
    member    TEXT    NOT NULL,
    group_id  TEXT    NOT NULL,
    -- Why the member first: a check starts at the person.
    PRIMARY KEY (member, group_id)
);
CREATE TABLE under (
    -- Why: one row for every pair of an outer and an inner group, straight or through others.
    inner_group  TEXT    NOT NULL,
    outer_group  TEXT    NOT NULL,
    -- Why the longest way between them: the limit on chains is about the longest one.
    steps        INTEGER NOT NULL,
    PRIMARY KEY (inner_group, outer_group)
);
-- Why this index: a new membership also needs everything below a group.
CREATE INDEX under_outer ON under (outer_group, inner_group);
CREATE TABLE locks (
    -- Why one row: groups are put into groups one after the other, so two can never close a loop together.
    name TEXT PRIMARY KEY
);
