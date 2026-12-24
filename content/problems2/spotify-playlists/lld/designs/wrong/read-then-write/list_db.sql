-- list_db.sql : the schema for this database.
-- Why one row for each playlist: the list is read and changed whole, and its row is the lock for a change.
CREATE TABLE playlists (
    playlist_id  TEXT    PRIMARY KEY,
    owner        TEXT    NOT NULL,
    version      BIGINT  NOT NULL,
    songs        TEXT    NOT NULL
);
