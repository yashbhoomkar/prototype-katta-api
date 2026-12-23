-- like_db.sql : the schema for this database.
-- Why this key: one person is one like of one photo, found by one lookup.
CREATE TABLE likes (
    photo_id   TEXT  NOT NULL,
    person_id  TEXT  NOT NULL,
    PRIMARY KEY (photo_id, person_id)
);
-- Why a kept number: a million likes cannot be counted on each look.
CREATE TABLE photos (
    photo_id  TEXT    PRIMARY KEY,
    likes     BIGINT  NOT NULL
);
