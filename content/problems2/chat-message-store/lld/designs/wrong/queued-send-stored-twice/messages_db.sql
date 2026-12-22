-- messages_db.sql : the schema. The database is split by chat (shards on the canvas), so every key starts with chat_id.
-- Wrong on purpose: nothing in the database keeps one send from being stored twice.
CREATE TABLE messages (
    chat_id        TEXT             NOT NULL,
    sender_id      TEXT             NOT NULL,
    client_msg_id  TEXT             NOT NULL,
    message_id     TEXT             NOT NULL,
    body           TEXT             NOT NULL,
    sent_at        DOUBLE PRECISION NOT NULL
);
-- Why: an open reads the latest 20 of one chat straight from this index, in send order.
CREATE INDEX messages_by_time ON messages (chat_id, sent_at, message_id);
-- Wrong on purpose: not unique, so the same job stored twice is two messages.
CREATE INDEX messages_by_id ON messages (chat_id, message_id);
