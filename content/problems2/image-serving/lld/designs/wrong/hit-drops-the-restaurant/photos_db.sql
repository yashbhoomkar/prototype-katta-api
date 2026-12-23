-- photos_db.sql : the schema for this database.
-- Why the name is the primary key: it keeps every name to one photo and indexes the only lookup there is.
CREATE TABLE photos (
    image_id      VARCHAR(32)  PRIMARY KEY,
    -- Why TEXT: problem.yaml sets no limit on a restaurant's id.
    restaurant_id TEXT         NOT NULL
);
