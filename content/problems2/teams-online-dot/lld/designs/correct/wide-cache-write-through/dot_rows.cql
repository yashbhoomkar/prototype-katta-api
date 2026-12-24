-- dot_rows.cql : the table. Sizes are set on the canvas.
-- Why one partition for each person: the reports are spread evenly, and a report is one write without a read.
CREATE TABLE seen (
    person_id text PRIMARY KEY,
    at_ms bigint
);
