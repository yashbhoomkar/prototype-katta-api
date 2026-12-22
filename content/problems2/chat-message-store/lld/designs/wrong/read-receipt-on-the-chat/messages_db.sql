-- messages_db.sql : the schema. The database is split by chat (shards on the canvas), so every key starts with chat_id.
-- Why this primary key: the database then keeps one message for one send, however often it is retried.
CREATE TABLE messages (
    chat_id        TEXT             NOT NULL,
    sender_id      TEXT             NOT NULL,
    client_msg_id  TEXT             NOT NULL,
    message_id     TEXT             NOT NULL,
    body           TEXT             NOT NULL,
    sent_at        DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (chat_id, sender_id, client_msg_id)
);
-- Why: an open reads the latest 20 of one chat straight from this index, in send order.
CREATE INDEX messages_by_time ON messages (chat_id, sent_at, message_id);
-- Why: a lookup finds one message of one chat by its id.
CREATE UNIQUE INDEX messages_by_id ON messages (chat_id, message_id);
-- Why: one row a chat for what the app shows beside it.
CREATE TABLE chats (
    chat_id  TEXT PRIMARY KEY,
    opens    BIGINT NOT NULL DEFAULT 0,
    unread   BIGINT NOT NULL DEFAULT 0,
    read_at  DOUBLE PRECISION
);
