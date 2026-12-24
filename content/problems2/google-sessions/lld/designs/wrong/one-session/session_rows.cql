-- session_rows.cql : the table. Sizes are set on the canvas.
-- Why the person as partition and the session in it: signing out everywhere reads one partition.
CREATE TABLE sessions (
    person_id text, sid text, device text, used_at bigint,
    PRIMARY KEY ((person_id), sid)
);
