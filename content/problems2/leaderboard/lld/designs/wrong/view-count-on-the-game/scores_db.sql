-- scores_db.sql : the schema for this database.
-- Why the player is the primary key: a player has one score and plays in one game at a time.
CREATE TABLE scores (
    player_id  TEXT    PRIMARY KEY,
    game_id    TEXT    NOT NULL,
    score      BIGINT  NOT NULL CHECK (score >= 0)
);
-- Why these three in this order: one game's top 100 is the first 100 entries of the index, ties included.
CREATE INDEX scores_top_idx ON scores (game_id, score DESC, player_id);
-- Why one row a game: the count the dashboard would read.
CREATE TABLE views (
    game_id  TEXT    PRIMARY KEY,
    seen     BIGINT  NOT NULL
);
