-- listings_db.sql : every listing, and the words it can be found by. No search engine holds a second copy.

-- Why: the record of each listing; a search only shows what this row says now.
CREATE TABLE restaurants (
    id          TEXT     PRIMARY KEY,
    name        TEXT     NOT NULL,
    area        TEXT     NOT NULL,
    eta_minutes INTEGER  NOT NULL,
    -- Why one text column: the menu is only ever read and written whole.
    dishes      TEXT     NOT NULL,
    -- Why kept: the update that stores a listing hands back the one it replaced, so only the changed words are written.
    replaced_area   TEXT,
    replaced_dishes TEXT,
    -- Why the default: a restaurant listed for the first time is open.
    is_open     BOOLEAN  NOT NULL DEFAULT TRUE
);

-- Why a table of our own: whole-word matching needs one index entry for each dish and each word of a dish.
CREATE TABLE dish_terms (
    area          TEXT    NOT NULL,
    term          TEXT    NOT NULL,
    -- Why: a whole dish comes before a word of a dish.
    whole         BOOLEAN NOT NULL,
    restaurant_id TEXT    NOT NULL,
    -- Why this order: a search knows the area and the words, so it reads only its own matches, and a change of one
    -- restaurant finds its rows by the same key.
    PRIMARY KEY (area, term, restaurant_id)
);
