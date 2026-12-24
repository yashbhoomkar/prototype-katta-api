-- visit_rows.cql : the table. Sizes are set on the canvas.
-- Why the rank in the key: a row is only ever added, so a write needs no read before it.
CREATE TABLE ranks (
    page text, day text, part int, register int, rank int,
    PRIMARY KEY ((page, day, part), register, rank)
);
