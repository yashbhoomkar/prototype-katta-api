-- chat_db.sql : the schema for this database.
-- Why one row for each channel: the setting.
CREATE TABLE channels (
    channel_id  TEXT     PRIMARY KEY,
    seconds     INTEGER  NOT NULL
);
-- Why this key: one row for each person in a channel, claimed by the write that moves it.
CREATE TABLE waits (
    channel_id  TEXT    NOT NULL,
    person_id   TEXT    NOT NULL,
    last_at     BIGINT  NOT NULL,
    PRIMARY KEY (channel_id, person_id)
);
-- Why the part first in the key: a busy channel is spread, and each part is read from a point in time order.
CREATE TABLE messages (
    room        TEXT  NOT NULL,
    message_id  TEXT  NOT NULL,
    body        TEXT  NOT NULL,
    PRIMARY KEY (room, message_id)
);
