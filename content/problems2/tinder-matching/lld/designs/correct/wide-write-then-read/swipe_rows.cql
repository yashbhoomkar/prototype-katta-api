-- swipe_rows.cql : the tables. Sizes are set on the canvas.
-- Why one partition for both halves: a read of the pair sees what both said.
CREATE TABLE pairs (
    low text, high text, low_yes boolean, high_yes boolean, matched_by text,
    PRIMARY KEY ((low, high))
);
-- Why the person as partition: the list of matches is one read.
CREATE TABLE matches (
    person_id text, other_id text,
    PRIMARY KEY ((person_id), other_id)
);
