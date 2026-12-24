-- unread_db.sql : the schema for this database.
-- Why a row for each channel: it holds the newest number, and locking it makes writers take turns.
CREATE TABLE channels (
    channel_id TEXT    PRIMARY KEY,
    newest     INTEGER NOT NULL
);
CREATE TABLE members (
    person_id  TEXT    NOT NULL,
    channel_id TEXT    NOT NULL,
    read_to    INTEGER NOT NULL,
    -- Why: how many messages above read_to the person wrote, which are not unread for them.
    own        INTEGER NOT NULL,
    -- Why the person first: all channels of one person are read together.
    PRIMARY KEY (person_id, channel_id)
);
CREATE TABLE messages (
    channel_id  TEXT    NOT NULL,
    number      INTEGER NOT NULL,
    writer      TEXT    NOT NULL,
    message_key TEXT    NOT NULL,
    PRIMARY KEY (channel_id, number),
    -- Why unique: a message that is sent twice is one message.
    UNIQUE (channel_id, message_key)
);
-- Why this index: the messages one person wrote above a number are counted without reading the others.
CREATE INDEX messages_writer ON messages (channel_id, writer, number);
