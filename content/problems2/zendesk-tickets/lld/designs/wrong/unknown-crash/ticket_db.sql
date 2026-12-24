-- ticket_db.sql : the schema for this database.
CREATE TABLE agents (
    agent_id  TEXT     PRIMARY KEY,
    online    BOOLEAN  NOT NULL,
    most      INTEGER  NOT NULL,
    held      INTEGER  NOT NULL,
    -- Why stored: "online and below most" is then one value that an index can find.
    free      BOOLEAN  NOT NULL
);
-- Why this index: the free agent with the least work is its first entry.
CREATE INDEX agents_free ON agents (free, held, agent_id);
CREATE TABLE tickets (
    -- Why a number that only grows: it says which ticket is the oldest; server clocks cannot.
    seq         BIGSERIAL  PRIMARY KEY,
    ticket_id   TEXT       UNIQUE,
    ticket_key  TEXT       NOT NULL UNIQUE,
    body        TEXT       NOT NULL,
    agent_id    TEXT,
    waiting     BOOLEAN    NOT NULL,
    closed      BOOLEAN    NOT NULL
);
-- Why: the oldest waiting ticket is the first entry.
CREATE INDEX tickets_waiting ON tickets (waiting, seq);
-- Why: the list of an agent is read straight from it, oldest first.
CREATE INDEX tickets_of_agent ON tickets (agent_id, closed, seq);
-- Why one row: every change that shares out tickets locks it, so they take turns.
CREATE TABLE board (
    id  INTEGER  PRIMARY KEY
);
