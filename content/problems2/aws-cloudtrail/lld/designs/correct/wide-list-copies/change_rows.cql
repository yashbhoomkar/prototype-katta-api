-- change_rows.cql : the tables. Sizes are set on the canvas.
-- Why the id as key: it decides which request of a change_key came first.
CREATE TABLE changes (
    change_id text PRIMARY KEY,
    who text, what text, item_id text, on_day int, pos text
);
-- Why clustered by place: a page is the next rows of one partition.
CREATE TABLE by_item (
    item_id text, pos text, change_id text, who text, what text,
    PRIMARY KEY ((item_id), pos)
);
-- Why the day in the partition: it bounds what one busy account puts in one place.
CREATE TABLE by_person (
    who text, on_day int, pos text, change_id text, what text,
    PRIMARY KEY ((who, on_day), pos)
);
