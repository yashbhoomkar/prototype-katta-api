-- posts_db.sql : the schema for this database.
-- Why one row a post: a feed is then the newest 20 rows of one user, and two posts never write the same row.
CREATE TABLE posts (
    n        BIGSERIAL  PRIMARY KEY,
    post_id  TEXT       NOT NULL,
    user_id  TEXT       NOT NULL,
    text     TEXT       NOT NULL,
    -- Wrong on purpose: a post is never removed by age; only 20 newer posts push it out of the feed.
    expires_at TIMESTAMPTZ NOT NULL
);
-- Why user and number together: the index holds one user's posts in order, so the newest 20 are read and nothing else.
CREATE INDEX posts_feed_idx ON posts (user_id, n);
