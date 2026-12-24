-- place_rows.cql : the table. Sizes are set on the canvas.
-- Why one partition for each driver: the writes of 300,000 drivers spread evenly.
CREATE TABLE places (
    driver_id text PRIMARY KEY,
    lat double,
    lng double,
    sent_at bigint
);
