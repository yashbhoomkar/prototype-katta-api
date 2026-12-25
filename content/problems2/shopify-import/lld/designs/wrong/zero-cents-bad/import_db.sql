-- import_db.sql : the schema for this database.
-- Why the place and the counts in one row: they change together with each batch.
CREATE TABLE imports (
    import_id  TEXT     PRIMARY KEY,
    total      INTEGER  NOT NULL,
    next_row   INTEGER  NOT NULL,
    done       INTEGER  NOT NULL,
    failed     INTEGER  NOT NULL
);
-- Why the rows are stored: a list of 50,000 does not fit into a message.
CREATE TABLE import_rows (
    import_id   TEXT     NOT NULL,
    row_no      INTEGER  NOT NULL,
    product_id  TEXT     NOT NULL,
    name        TEXT     NOT NULL,
    cents       BIGINT   NOT NULL,
    PRIMARY KEY (import_id, row_no)
);
-- Why the id as key: a product is there once, however often it is imported.
CREATE TABLE products (
    product_id  TEXT    PRIMARY KEY,
    name        TEXT    NOT NULL,
    cents       BIGINT  NOT NULL
);
