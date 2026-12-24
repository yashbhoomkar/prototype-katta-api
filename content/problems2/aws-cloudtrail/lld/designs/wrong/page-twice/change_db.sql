-- change_db.sql : the schema for this database.
-- Why one row for each change: nothing is ever updated.
CREATE TABLE change_log (
    change_id  TEXT     PRIMARY KEY,
    who        TEXT     NOT NULL,
    what       TEXT     NOT NULL,
    item_id    TEXT     NOT NULL,
    on_day     INTEGER  NOT NULL,
    -- Why time and id as one text: it is the order of a list and the place where the next page starts.
    pos        TEXT     NOT NULL
);
-- Why one index for each list: a page is read straight from it.
CREATE INDEX changes_of_item ON change_log (item_id, pos);
CREATE INDEX changes_of_person ON change_log (who, on_day, pos);
