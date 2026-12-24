-- trip_rows.cql : the tables, one for each question. Sizes are set on the canvas.
-- Why keyed by the trip: every button and every look names it, and trips spread over the nodes.
CREATE TABLE trips (
    trip_id text PRIMARY KEY, rider_id text, state text,
    by_accept text, by_start text, by_finish text, by_cancel text
);
-- Why one row for each rider: it points to the newest trip, and a lightweight transaction moves it.
CREATE TABLE riders (rider_id text PRIMARY KEY, trip_id text);
