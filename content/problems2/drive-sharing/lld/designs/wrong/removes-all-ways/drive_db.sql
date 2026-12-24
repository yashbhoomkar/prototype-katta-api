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
    -- Why a column of its own: the walk down a chain only follows groups.
    is_group  BOOLEAN NOT NULL,
    -- Why the member first: a check walks from the person up.
    PRIMARY KEY (member, group_id)
);
-- Why this index: the depth check walks from a group down.
CREATE INDEX members_down ON members (group_id, is_group);
CREATE TABLE locks (
    -- Why one row: groups are put into groups one after the other, so two can never close a loop together.
    name TEXT PRIMARY KEY
);
