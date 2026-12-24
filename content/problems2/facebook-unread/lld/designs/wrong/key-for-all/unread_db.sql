-- unread_db.sql : the schema for this database.
-- Why a row for each person: a change locks it, so each answer is the number right after its own change.
CREATE TABLE people (
    person_id  TEXT  PRIMARY KEY
);
-- Why a row for each message and no stored number: a number that is counted cannot drift away from the list.
CREATE TABLE messages (
    person_id    TEXT     NOT NULL,
    message_key  TEXT     NOT NULL,
    unread       BOOLEAN  NOT NULL,
    PRIMARY KEY (person_id, message_key)
);
-- Why this index: counting then touches only the unread rows of one person, however many were read before.
CREATE INDEX messages_unread ON messages (person_id, unread);
