-- invite_db.sql : the schema for this database.
-- Why one row for a person: the code, the join, the first payment and the rewards are all read by the person.
CREATE TABLE people (
    person_id   TEXT    PRIMARY KEY,
    code        TEXT,
    joined      INT,
    inviter     TEXT,
    payment_id  TEXT,
    rewarded    INT,
    friends     INT     NOT NULL,
    cents       BIGINT  NOT NULL
);
-- Why unique: a join finds the person by the code, and two people never share one.
CREATE UNIQUE INDEX people_code ON people (code);
