-- scores_db.sql : the schema for this database.
-- Why the player is the primary key: a player has one score and plays in one game at a time.
CREATE TABLE scores (
    player_id  TEXT    PRIMARY KEY,
    game_id    TEXT    NOT NULL,
    score      BIGINT  NOT NULL CHECK (score >= 0)
);
-- Wrong on purpose: no index, so a list reads the whole table.
