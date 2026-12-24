"""What the monitoring service does only for Azure's log ingestion and query clients (cloud/azure/monitor.py): rows of
a custom table. Why apart from monitoring.py: `monitoring("name")` writes plain log lines.
"""

import json

from .managed import extends
from .monitoring import MonitoringPart


@extends(MonitoringPart)
class MonitoringTables:
    """Added to MonitoringPart. `_tables`: table -> the newest rows, as many as log lines are kept."""

    def _do_log_rows(self, table, rows):
        """One upload request. Why the rows are log lines too: the same state a test reads for `log`."""
        held = self._tables.setdefault(table, [])
        now = self._clock.epoch_ms
        for row in rows:
            held.append((now, row))
            self._logs.append(f"{table} {json.dumps(row, sort_keys=True)}")
        del held[:-self._lat["log_lines_kept"]]
        self._stats["log_lines"] += len(rows)

    def _do_get_rows(self, tables):
        """For each table asked: its [(epoch ms, row)], or None for one nothing was uploaded to."""
        return [None if name not in self._tables else [(at, dict(row)) for at, row in self._tables[name]]
                for name in tables]
