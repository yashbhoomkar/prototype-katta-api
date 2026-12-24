-- rider_db.sql : the schema for this database.
-- Why order_id on the rider: one column holds at most one order, so a rider never has two.
CREATE TABLE riders (
    rider_id  TEXT  PRIMARY KEY,
    name      TEXT  NOT NULL,
    order_id  TEXT
);
-- Why this key: it lets an order have only one rider, and finds him by one lookup.
CREATE TABLE orders (
    order_id  TEXT  PRIMARY KEY,
    rider_id  TEXT  NOT NULL
);
