-- view_rows.cql : the tables, one for each question. Sizes are set on the canvas.
-- Why this key: the viewers of one profile lie together, one row for each viewer.
CREATE TABLE views (
    person_id text, viewer_id text, seen_at bigint, hidden boolean,
    PRIMARY KEY ((person_id), viewer_id)
);
