-- photos_db.sql : the schema for this database.
CREATE TABLE photos (
    image_id      VARCHAR(32)  PRIMARY KEY,
    restaurant_id TEXT         NOT NULL,
    pieces        INTEGER      NOT NULL
);
-- Why the key is (name, number): each piece is found by its place.
CREATE TABLE pieces (
    image_id VARCHAR(32)   NOT NULL,
    n        INTEGER       NOT NULL,
    body     VARCHAR(2000) NOT NULL,
    PRIMARY KEY (image_id, n)
);
