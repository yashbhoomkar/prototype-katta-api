-- listings_db.sql : the record of every listing. The search engine is only a copy of it.
CREATE TABLE restaurants (
    id          TEXT     PRIMARY KEY,
    name        TEXT     NOT NULL,
    area        TEXT     NOT NULL,
    eta_minutes INTEGER  NOT NULL,
    -- Why one text column: the menu is only ever read and written whole.
    dishes      TEXT     NOT NULL,
    -- Why the default: a restaurant listed for the first time is open.
    is_open     BOOLEAN  NOT NULL DEFAULT TRUE
);

-- How often each dish was searched.
CREATE TABLE searches (
    words TEXT    PRIMARY KEY,
    times INTEGER NOT NULL
);
