-- story_db.sql : the schema for this database.
-- Why a number from the database: it names the story and also says which of two was posted first.
CREATE TABLE stories (
    story_no    BIGSERIAL  PRIMARY KEY,
    writer_id   TEXT       NOT NULL,
    photo_url   TEXT       NOT NULL,
    created_ms  BIGINT     NOT NULL
);
-- Why this index: the live stories of one writer, without reading the older ones.
CREATE INDEX stories_by_writer ON stories (writer_id, created_ms);
-- Why this key: a person's view of a story is counted once.
CREATE TABLE views (
    story_no   BIGINT  NOT NULL,
    person_id  TEXT    NOT NULL,
    PRIMARY KEY (story_no, person_id)
);
-- Why this index: the marks of one viewer for a list of stories.
CREATE INDEX views_by_person ON views (person_id, story_no);
