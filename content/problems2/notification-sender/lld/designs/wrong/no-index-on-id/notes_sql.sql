-- notes_db.sql -- relational database. Sizes (replicas, shards) are set on the canvas.
-- Wrong on purpose: no primary key and no index on id.
CREATE TABLE notes (
  id TEXT NOT NULL,
  status TEXT NOT NULL
);
