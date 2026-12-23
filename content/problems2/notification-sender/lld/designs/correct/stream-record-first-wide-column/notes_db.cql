-- notes_db.cql -- wide-column table. Sizes (partitions) are set on the canvas.
-- Why the id as the whole key: a row is written and read only by its notification's id.
CREATE TABLE notes (
  id text PRIMARY KEY,
  status text
);
