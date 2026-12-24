-- view_db.sql : the schema for this database.
-- Why this key: one row for each viewer of a profile, so a viewer is counted once however often they look.
CREATE TABLE views (
    person_id  TEXT     NOT NULL,
    viewer_id  TEXT     NOT NULL,
    seen_at    BIGINT   NOT NULL,
    private    BOOLEAN  NOT NULL,
    PRIMARY KEY (person_id, viewer_id)
);
-- Why: both questions ask for one profile's newest looks, so they walk only the rows inside the window.
CREATE INDEX views_recent ON views (person_id, seen_at DESC);
