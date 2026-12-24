-- square_db.sql : the schema for this database.
-- Why one row for each driver: a driver is in one square only.
CREATE TABLE drivers (
    driver_id  TEXT     NOT NULL,
    square_id  TEXT     NOT NULL,
    free       INTEGER  NOT NULL,
    PRIMARY KEY (driver_id, square_id)
);
-- Why this index: a question reads the free drivers of 9 squares without looking at the others.
CREATE INDEX drivers_of_square ON drivers (square_id, free, driver_id);
