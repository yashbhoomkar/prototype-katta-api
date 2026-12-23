-- posts_db.sql : the schema for this database.
-- Why one row a post: a feed is then the newest 20 rows of one user, and two posts never write the same row.
CREATE TABLE posts (
    n        BIGSERIAL  PRIMARY KEY,
    post_id  TEXT       NOT NULL,
    user_id  TEXT       NOT NULL,
    text     TEXT       NOT NULL
);
-- Wrong on purpose: nothing finds the posts of one user.
