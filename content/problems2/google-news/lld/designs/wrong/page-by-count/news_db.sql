-- news_db.sql : the schema for this database.
-- Why the unique url: one url is one article.
CREATE TABLE articles (
    article_id    BIGSERIAL  PRIMARY KEY,
    url           TEXT       NOT NULL UNIQUE,
    source        TEXT       NOT NULL,
    title         TEXT       NOT NULL,
    topic         TEXT       NOT NULL,
    published_at  BIGINT     NOT NULL,
    sort_key      TEXT       NOT NULL
);
-- Why these two: a page of one topic, and of all, is read in its order without sorting.
CREATE INDEX articles_by_topic ON articles (topic, sort_key);
CREATE INDEX articles_by_place ON articles (sort_key);
