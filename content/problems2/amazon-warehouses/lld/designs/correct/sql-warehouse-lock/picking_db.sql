-- picking_db.sql : the schema for this database.
-- Why a row for each product of a warehouse: a reservation reads and changes only the products it needs.
CREATE TABLE stock (
    warehouse_id  TEXT     NOT NULL,
    product       TEXT     NOT NULL,
    free          INTEGER  NOT NULL,
    PRIMARY KEY (warehouse_id, product)
);
-- Why this index: the warehouses that have a product are found in the order of their names.
CREATE INDEX stock_by_product ON stock (product, warehouse_id);
-- Why a row for each warehouse: it is what a change of its counts locks.
CREATE TABLE warehouses (
    warehouse_id  TEXT  PRIMARY KEY
);
-- Why the unique order_key: one order reserves once. needs is kept so a release knows what to give back.
CREATE TABLE reservations (
    reservation_id  TEXT     PRIMARY KEY,
    order_key       TEXT     NOT NULL UNIQUE,
    warehouse_id    TEXT     NOT NULL,
    needs           TEXT     NOT NULL,
    released        BOOLEAN  NOT NULL
);
