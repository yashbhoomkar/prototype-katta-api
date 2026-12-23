-- clicks_log.cql -- the Bigtable table of the click log: the row key is the code and the message's id, so a report
-- reads one link's clicks as one range.
CREATE TABLE clicks (row_key text PRIMARY KEY, cf text) WITH families = 'cf:maxversions=1';
