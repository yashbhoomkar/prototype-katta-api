-- pastes_db.sql : the schema for this database.
-- Why BIGSERIAL as the primary key: the database hands out each number once, and the open looks pastes up by it.
CREATE TABLE pastes (
    n     BIGSERIAL      PRIMARY KEY,
    body  VARCHAR(10000) NOT NULL
);
