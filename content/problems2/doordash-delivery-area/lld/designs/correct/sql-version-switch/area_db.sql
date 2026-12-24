-- area_db.sql : the schema for this database.
-- Why: the version of the area that counts now.
CREATE TABLE restaurants (
    restaurant_id  TEXT  PRIMARY KEY,
    version        TEXT  NOT NULL
);
-- Why the square first in the key: the answer is stored the way it is asked.
CREATE TABLE squares (
    square_id      TEXT  NOT NULL,
    restaurant_id  TEXT  NOT NULL,
    version        TEXT  NOT NULL,
    PRIMARY KEY (square_id, restaurant_id, version)
);
-- Why: an old version is removed by this.
CREATE INDEX squares_of_version ON squares (restaurant_id, version);
