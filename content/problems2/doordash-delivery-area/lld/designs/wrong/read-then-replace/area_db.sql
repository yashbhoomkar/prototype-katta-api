-- area_db.sql : the schema for this database.
-- Why a row for each restaurant: a change locks it.
CREATE TABLE restaurants (
    restaurant_id  TEXT  PRIMARY KEY,
    area           TEXT  NOT NULL DEFAULT ''
);
-- Why the square first in the key: the answer is stored the way it is asked.
CREATE TABLE squares (
    square_id      TEXT  NOT NULL,
    restaurant_id  TEXT  NOT NULL,
    PRIMARY KEY (square_id, restaurant_id)
);
-- Why: a change removes all rows of one restaurant.
CREATE INDEX squares_of_restaurant ON squares (restaurant_id);
