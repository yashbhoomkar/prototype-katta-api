-- role_db.sql : the schema for this database.
CREATE TABLE roles (
    server_id TEXT NOT NULL,
    role      TEXT NOT NULL,
    allow     TEXT NOT NULL,
    -- Why the server first: a role belongs to one server.
    PRIMARY KEY (server_id, role)
);
-- Why a row for each member too: locking it makes two changes of one member take turns.
CREATE TABLE members (
    server_id TEXT    NOT NULL,
    person_id TEXT    NOT NULL,
    version   INTEGER NOT NULL,
    PRIMARY KEY (server_id, person_id)
);
-- Why this key: all roles of one member are read together.
CREATE TABLE member_roles (
    server_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    role      TEXT NOT NULL,
    PRIMARY KEY (server_id, person_id, role)
);
CREATE TABLE denies (
    server_id TEXT NOT NULL,
    channel   TEXT NOT NULL,
    role      TEXT NOT NULL,
    deny      TEXT NOT NULL,
    PRIMARY KEY (server_id, channel, role)
);
