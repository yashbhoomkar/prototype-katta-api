-- messages_wc.cql : the tables, one for each question. Sizes are set on the canvas.
-- Wrong on purpose: an acknowledged message is never lost, so no row may expire.
-- Why this key: one row for one send, so IF NOT EXISTS keeps a retry from making a second message.
CREATE TABLE sends (
    chat_id text, sender_id text, client_msg_id text, message_id text, body text, sent_ms bigint,
    PRIMARY KEY ((chat_id, sender_id, client_msg_id))
) WITH default_time_to_live = 86400;
-- Why clustered by time, newest first: a chat's latest 20 are the first 20 rows of its partition.
CREATE TABLE messages_by_chat (
    chat_id text, sent_ms bigint, message_id text, sender_id text, body text,
    PRIMARY KEY ((chat_id), sent_ms, message_id)
) WITH CLUSTERING ORDER BY (sent_ms DESC, message_id DESC) AND default_time_to_live = 86400;
-- Why its own table: a wide-column store reads only by a partition key, and a lookup knows only the id.
CREATE TABLE messages_by_id (
    message_id text PRIMARY KEY, chat_id text, sender_id text, body text, sent_ms bigint
) WITH default_time_to_live = 86400;
