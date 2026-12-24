"""What the vector database does only for boto3's S3 Vectors client (cloud/aws/s3vectors.py): listing a collection's
vectors. Why apart from vector.py: `vector("name")` has no listing.
"""

from .managed import extends
from .vector import VectorPart


@extends(VectorPart)
class VectorNative:
    """Added to VectorPart; uses its collections and records."""

    def _list(self, ctx, spaces, namespace, with_values, with_metadata):
        out = []
        for key, row in sorted(spaces.get(namespace, {}).items()):
            record = self._record(key, row)
            out.append({"id": key, **({"values": record["values"]} if with_values else {}),
                        **({"metadata": record["metadata"]} if with_metadata else {})})
        return out
