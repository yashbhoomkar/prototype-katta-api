-- cpu_db.sql : the schema for this database.
-- Why this key: a second of a machine is stored once, and one hour or day of a machine is one short range of it.
CREATE TABLE readings (
    machine_id  TEXT     NOT NULL,
    at          BIGINT   NOT NULL,
    percent     INTEGER  NOT NULL
);
CREATE INDEX readings_time ON readings (machine_id, at);
