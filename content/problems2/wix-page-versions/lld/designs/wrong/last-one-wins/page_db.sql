-- page_db.sql : the schema for this database.
-- Why a row for each site: it holds the draft and which version is live, and writers lock it.
CREATE TABLE sites (
    site_id        TEXT     PRIMARY KEY,
    draft_version  INTEGER  NOT NULL,
    based_on       INTEGER  NOT NULL,
    draft          TEXT     NOT NULL,
    page_version   INTEGER  NOT NULL
);
-- Why this key: a version is written once and found by site and number.
CREATE TABLE pages (
    site_id       TEXT     NOT NULL,
    page_version  INTEGER  NOT NULL,
    blocks        TEXT     NOT NULL,
    PRIMARY KEY (site_id, page_version)
);
