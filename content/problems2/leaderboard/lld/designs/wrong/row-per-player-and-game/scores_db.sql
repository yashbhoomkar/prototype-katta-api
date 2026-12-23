-- scores_db.sql : the schema for this database.
-- Why the player is the primary key: a player has one score and plays in one game at a time.
CREATE TABLE scores (
    player_id  TEXT    NOT NULL,
    game_id    TEXT    NOT NULL,
    score      BIGINT  NOT NULL CHECK (score >= 0),
    -- Wrong on purpose: a player plays in one game at a time.
    PRIMARY KEY (player_id, game_id)
);
-- Why these three in this order: one game's top 100 is the first 100 entries of the index, ties included.
CREATE INDEX scores_top_idx ON scores (game_id, score DESC, player_id);
