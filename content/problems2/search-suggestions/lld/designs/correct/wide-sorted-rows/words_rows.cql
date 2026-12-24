-- words_rows.cql : the schema for this database.
-- Why: the count of each word, and the last record counted for it.
CREATE TABLE counts (
    word  text PRIMARY KEY,
    n     bigint,
    upto  bigint
);
-- Why this order: the rows of a prefix then lie as the answer wants them, the most searched first.
CREATE TABLE tops (
    prefix  text,
    n       bigint,
    word    text,
    PRIMARY KEY (prefix, n, word)
) WITH CLUSTERING ORDER BY (n DESC, word ASC);
