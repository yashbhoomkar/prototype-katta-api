-- unread_db.sql : the schema for this database.
-- Why a stored number: most requests only ask for it, and it is then one row to read.
CREATE TABLE people (
    person_id  TEXT     PRIMARY KEY,
    unread     INTEGER  NOT NULL
);
-- Why a row for each message: the key shows that a message came before, and whether it was read.
CREATE TABLE messages (
    person_id    TEXT     NOT NULL,
    message_key  TEXT     NOT NULL,
    unread       BOOLEAN  NOT NULL,
    PRIMARY KEY (person_id, message_key)
);
