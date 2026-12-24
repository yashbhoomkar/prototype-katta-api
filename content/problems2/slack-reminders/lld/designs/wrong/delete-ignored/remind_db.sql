-- remind_db.sql : the schema for this database.
-- Why `deleted` and not removing the row: deleting twice answers the same.
CREATE TABLE reminders (
    reminder_id  TEXT              PRIMARY KEY,
    person_id    TEXT              NOT NULL,
    text         TEXT              NOT NULL,
    due_at       DOUBLE PRECISION  NOT NULL,
    deleted      BOOLEAN           NOT NULL
);
-- Why: a person's messages are one range of this index, newest first, however many reminders there are.
CREATE INDEX reminders_by_person ON reminders (person_id, due_at);
