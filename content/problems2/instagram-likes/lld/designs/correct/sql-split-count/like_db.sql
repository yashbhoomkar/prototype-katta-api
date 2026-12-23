-- like_db.sql : the schema for this database.
-- Why this key: one person is one like of one photo, found by one lookup.
CREATE TABLE likes (
    photo_id   TEXT  NOT NULL,
    person_id  TEXT  NOT NULL,
    PRIMARY KEY (photo_id, person_id)
);
-- Why the number is split in parts: the likes of a star's photo then do not all wait for one row.
CREATE TABLE like_parts (
    photo_id  TEXT    NOT NULL,
    part      INT     NOT NULL,
    n         BIGINT  NOT NULL,
    PRIMARY KEY (photo_id, part)
);
