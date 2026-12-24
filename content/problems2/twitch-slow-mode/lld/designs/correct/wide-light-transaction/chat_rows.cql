-- chat_rows.cql : the tables, one for each question. Sizes are set on the canvas.
-- Why one row for each channel: the setting.
CREATE TABLE channels (
    channel_id text PRIMARY KEY, seconds int
);
-- Why this key: one row for each person in a channel, the one the condition guards.
CREATE TABLE waits (
    channel_id text, person_id text, last_at bigint,
    PRIMARY KEY ((channel_id, person_id))
);
-- Why the part as the partition: a busy channel is spread; the ids are clustered oldest first.
CREATE TABLE messages (
    room text, message_id text, body text,
    PRIMARY KEY ((room), message_id)
);
