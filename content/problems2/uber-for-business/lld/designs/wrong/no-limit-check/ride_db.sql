-- ride_db.sql : the schema for this database.
-- Why a row for each company: its two limits, read by every ride.
CREATE TABLE companies (
    company_id           TEXT    PRIMARY KEY,
    worker_day_cents     BIGINT  NOT NULL,
    company_month_cents  BIGINT  NOT NULL
);
-- Why this key: one ride_id counts once for a company.
CREATE TABLE rides (
    company_id  TEXT    NOT NULL,
    ride_id     TEXT    NOT NULL,
    worker_id   TEXT    NOT NULL,
    day         TEXT    NOT NULL,
    cents       BIGINT  NOT NULL,
    PRIMARY KEY (company_id, ride_id)
);
-- Why a counter for each month: the sum of a month is one read, however many rides it has.
CREATE TABLE company_months (
    company_id  TEXT    NOT NULL,
    month       TEXT    NOT NULL,
    spent       BIGINT  NOT NULL,
    PRIMARY KEY (company_id, month)
);
-- Why a counter for each worker's day: the check is one row.
CREATE TABLE worker_days (
    company_id  TEXT    NOT NULL,
    worker_id   TEXT    NOT NULL,
    day         TEXT    NOT NULL,
    spent       BIGINT  NOT NULL,
    PRIMARY KEY (company_id, worker_id, day)
);
