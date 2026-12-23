-- messages_db.sql : the schema.
-- Why this primary key: the database then keeps one message for one send.
CREATE TABLE messages (
    chat_id        TEXT             NOT NULL,
    sender_id      TEXT             NOT NULL,
    client_msg_id  TEXT             NOT NULL,
    message_id     TEXT             NOT NULL,
    body           TEXT             NOT NULL,
    sent_at        DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (sender_id, client_msg_id, chat_id)
);
-- Wrong on purpose: nothing here starts with chat_id.
CREATE UNIQUE INDEX messages_by_id ON messages (message_id);
