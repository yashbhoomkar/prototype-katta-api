-- chart_db.sql : the schema for this database.
-- Why the key: a play_id is counted once.
CREATE TABLE plays (
    play_id  TEXT  PRIMARY KEY
);
-- Why the city and the minute first: the list of a city reads only its last hour. Why the part: workers of one popular
-- song do not wait for one row.
CREATE TABLE minutes (
    city_id  TEXT     NOT NULL,
    minute   BIGINT   NOT NULL,
    song_id  TEXT     NOT NULL,
    part     INTEGER  NOT NULL,
    n        BIGINT   NOT NULL,
    PRIMARY KEY (city_id, minute, song_id, part)
);
