-- review_rows.cql : the tables, one for each question. Sizes are set on the canvas.
-- Why one row for each home: the average is one read; the last review is kept here until it is copied.
CREATE TABLE homes (
    home_id text PRIMARY KEY, total bigint, n bigint, version bigint,
    guest_id text, stars int, words text, at bigint, old_at bigint
);
-- Why this key: a guest's earlier review of a home is one read.
CREATE TABLE reviews (
    home_id text, guest_id text, stars int, words text, at bigint,
    PRIMARY KEY ((home_id), guest_id)
);
-- Why clustered by time, newest first: a page is the next 20 rows of the home's partition.
CREATE TABLE newest (
    home_id text, at bigint, guest_id text, stars int, words text, gone boolean,
    PRIMARY KEY ((home_id), at)
) WITH CLUSTERING ORDER BY (at DESC);
