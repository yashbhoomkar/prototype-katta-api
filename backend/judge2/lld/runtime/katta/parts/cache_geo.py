"""The cache's geo, HyperLogLog and bitmap commands.

Why geo is a sorted set here too: real Redis stores each point as a 52-bit geohash score, which is why GEOPOS gives
back slightly different numbers than were added; the same encoding gives the same numbers here.
Why HyperLogLog counts exactly: real Redis is within 0.81 % and in practice exact for the small counts a test makes;
only its memory is modelled (at most 12 KB).
"""

from math import asin, cos, radians, sin, sqrt

from ..errors import ResponseError
from .cache_values import WRONGTYPE, blen, from_bytes, to_bytes, to_float, to_int
from .cache_commands import string_bytes

_STEP = 26                                   # Why 26: bits per axis, 52 in all, what a double holds exactly
_LAT = (-85.05112878, 85.05112878)           # Why: the latitudes a Redis geo index accepts
_LON = (-180.0, 180.0)
_EARTH_M = 6372797.560856                    # Why this radius: the one Redis measures with
_UNITS = {"m": 1.0, "km": 1000.0, "mi": 1609.34, "ft": 0.3048}
_HLL_MAX_BYTES = 12304


def _encode(lon, lat):
    """The 52-bit score of a point: latitude bits on even places, longitude bits on odd ones."""
    x = int((lat - _LAT[0]) / (_LAT[1] - _LAT[0]) * (1 << _STEP))
    y = int((lon - _LON[0]) / (_LON[1] - _LON[0]) * (1 << _STEP))
    bits = 0
    for i in range(_STEP):
        bits |= ((x >> i) & 1) << (2 * i) | ((y >> i) & 1) << (2 * i + 1)
    return bits


def _decode(score):
    """The centre of the cell the score names."""
    bits, x, y = int(score), 0, 0
    for i in range(_STEP):
        x |= ((bits >> (2 * i)) & 1) << i
        y |= ((bits >> (2 * i + 1)) & 1) << i
    out = []
    for n, (low, high) in ((y, _LON), (x, _LAT)):
        a = low + (n * 1.0 / (1 << _STEP)) * (high - low)
        b = low + ((n + 1) * 1.0 / (1 << _STEP)) * (high - low)
        out.append((a + b) / 2)
    return out[0], out[1]


def _meters(a, b):
    """Great-circle distance between two (lon, lat) points (Redis' haversine)."""
    lon1, lat1, lon2, lat2 = map(radians, (*a, *b))
    u = sin((lat2 - lat1) / 2)
    v = sin((lon2 - lon1) / 2)
    return 2.0 * _EARTH_M * asin(sqrt(u * u + cos(lat1) * cos(lat2) * v * v))


def _unit(name):
    factor = _UNITS.get(str(name).lower())
    if factor is None:
        raise ResponseError("unsupported unit provided. please use M, KM, FT, MI")
    return factor


class GeoCommands:
    """GEO*, PF* and bit commands."""

    def geo_commands(self):
        return {
            "GEOADD": (self._cmd_geoadd, True), "GEOPOS": (self._cmd_geopos, False),
            "GEODIST": (self._cmd_geodist, False), "GEOSEARCH": (self._cmd_geosearch, False),
            "GEORADIUS": (self._cmd_georadius, False), "GEORADIUSBYMEMBER": (self._cmd_georadiusbymember, False),
            "PFADD": (self._cmd_pfadd, True), "PFCOUNT": (self._cmd_pfcount, False),
            "PFMERGE": (self._cmd_pfmerge, True),
            "SETBIT": (self._cmd_setbit, True), "GETBIT": (self._cmd_getbit, False),
            "BITCOUNT": (self._cmd_bitcount, False), "BITPOS": (self._cmd_bitpos, False),
            "BITOP": (self._cmd_bitop, True),
        }

    # ---- geo --------------------------------------------------------------------------------------------------
    def _cmd_geoadd(self, key, points, nx=False, xx=False, ch=False):
        pairs = []
        for lon_text, lat_text, member in points:   # every point is checked before anything is stored
            lon, lat = to_float(lon_text), to_float(lat_text)
            if not (_LON[0] <= lon <= _LON[1] and _LAT[0] <= lat <= _LAT[1]):
                raise ResponseError(f"invalid longitude,latitude pair {lon:.6f},{lat:.6f}")
            pairs.append((str(_encode(lon, lat)), member))
        return self._cmd_zadd(key, pairs, nx=nx, xx=xx, ch=ch)

    def _points(self, key):
        entry = self._entry(key, "zset", read=True)
        if entry is None:
            return {}
        self._touch(key)
        return entry.value.scores

    def _cmd_geopos(self, key, members):
        scores = self._points(key)
        return [None if m not in scores else _decode(scores[m]) for m in members]

    def _cmd_geodist(self, key, one, two, unit="m"):
        factor, scores = _unit(unit), self._points(key)
        if one not in scores or two not in scores:
            return None
        return float(f"{_meters(_decode(scores[one]), _decode(scores[two])) / factor:.4f}")

    def _cmd_geosearch(self, key, member=None, longitude=None, latitude=None, unit="m", radius=None, width=None,
                       height=None, sort=None, count=None, any=False, withcoord=False, withdist=False,  # noqa: A002
                       withhash=False):
        """Members inside a circle or a box. Why every member is measured: the simulator has no geohash cells to skip
        with, and the meter is charged for the matches, as a real search is charged for its candidates."""
        factor = _unit(unit)
        if (member is None) == (longitude is None or latitude is None):
            raise ResponseError("exactly one of FROMMEMBER or FROMLONLAT can be specified for GEOSEARCH")
        if (radius is None) == (width is None or height is None):
            raise ResponseError("exactly one of BYRADIUS and BYBOX can be specified for GEOSEARCH")
        n = None if count is None else to_int(count)
        if n is not None and n <= 0:
            raise ResponseError("COUNT must be > 0")
        scores = self._points(key)
        if member is not None:
            if member not in scores:
                raise ResponseError("could not decode requested zset member")
            centre = _decode(scores[member])
        else:
            centre = (to_float(longitude), to_float(latitude))
        found = []
        for name, score in scores.items():
            point = _decode(score)
            meters = _meters(centre, point)
            if radius is not None:
                inside = meters <= to_float(radius) * factor
            else:
                inside = (_meters((centre[0], point[1]), point) <= to_float(width) * factor / 2
                          and _meters((point[0], centre[1]), point) <= to_float(height) * factor / 2)
            if inside:
                found.append((meters, int(score), name, point))
        self._touched += len(scores)
        # Why nearest first under COUNT without ANY: Redis sorts before it cuts
        if sort is not None or (n is not None and not any):
            found.sort(key=lambda f: f[0], reverse=str(sort).upper() == "DESC")
        found = found if n is None else found[:n]
        if not (withcoord or withdist or withhash):
            return [f[2] for f in found]
        out = []
        for meters, bits, name, point in found:
            row = [name]
            if withdist:
                row.append(float(f"{meters / factor:.4f}"))
            if withhash:
                row.append(bits)
            if withcoord:
                row.append(point)
            out.append(row)
        return out

    def _cmd_georadius(self, key, longitude, latitude, radius, unit="m", **options):
        return self._cmd_geosearch(key, longitude=longitude, latitude=latitude, radius=radius, unit=unit, **options)

    def _cmd_georadiusbymember(self, key, member, radius, unit="m", **options):
        return self._cmd_geosearch(key, member=member, radius=radius, unit=unit, **options)

    # ---- HyperLogLog ------------------------------------------------------------------------------------------
    def _hll(self, key):
        entry = self._data.get(key)
        if entry is not None and entry.kind != "hll":
            raise ResponseError("WRONGTYPE Key is not a valid HyperLogLog string value."
                                if entry.kind == "string" else WRONGTYPE)
        return entry

    # Why 3 bytes a new element up to 12 KB: Redis' sparse form grows until it turns dense
    def _hll_add(self, key, entry, elements):
        before = len(entry.value)
        entry.value.update(dict.fromkeys(elements))
        self._grow(entry, min(_HLL_MAX_BYTES, 16 + 3 * len(entry.value)) - min(_HLL_MAX_BYTES, 16 + 3 * before))
        return len(entry.value) != before

    def _cmd_pfadd(self, key, *elements):
        entry = self._hll(key)
        created = entry is None
        if created:
            entry = self._add(key, "hll", {}, 16)
        changed = self._hll_add(key, entry, elements)
        self._touch(key)
        return int(changed or created)

    def _cmd_pfcount(self, *keys):
        entries = [e for e in map(self._hll, keys) if e is not None]
        if len(entries) == 1:
            return len(entries[0].value)
        self._touched += sum(len(e.value) for e in entries)
        return len(set().union(*(e.value for e in entries)))

    def _cmd_pfmerge(self, target, sources):
        entries = [e for e in map(self._hll, sources) if e is not None]
        entry = self._hll(target)
        if entry is None:
            entry = self._add(target, "hll", {}, 16)
        for other in entries:
            self._hll_add(target, entry, list(other.value))
        return True

    # ---- bitmaps (a string read bit by bit; bit 0 is the highest bit of the first byte) --------------------------
    def _bits(self, key, read=True):
        entry = self._entry(key, "string", read=read)
        return entry, b"" if entry is None else to_bytes(entry.value)

    def _cmd_setbit(self, key, offset, value):
        try:
            at = to_int(offset)
        except ResponseError:
            at = -1
        if not 0 <= at < 2 ** 32:
            raise ResponseError("bit offset is not an integer or out of range")
        if value not in ("0", "1"):
            raise ResponseError("bit is not an integer or out of range")
        entry, data = self._bits(key, read=False)
        byte, mask = at // 8, 0x80 >> (at % 8)
        buf = bytearray(data)
        if len(buf) <= byte:
            buf.extend(bytes(byte + 1 - len(buf)))
        old = int(bool(buf[byte] & mask))
        buf[byte] = buf[byte] | mask if value == "1" else buf[byte] & ~mask
        self._store_string(key, entry, from_bytes(buf))
        return old

    def _cmd_getbit(self, key, offset):
        at = to_int(offset)
        if not 0 <= at < 2 ** 32:
            raise ResponseError("bit offset is not an integer or out of range")
        data = self._bits(key)[1]
        return int(at // 8 < len(data) and bool(data[at // 8] & (0x80 >> (at % 8))))

    def _bit_window(self, data, start, end, mode):
        """The bits [a, b) of a BITCOUNT / BITPOS range given in bytes or bits."""
        unit = 1 if str(mode).upper() == "BIT" else 8
        if str(mode).upper() not in ("BIT", "BYTE"):
            raise ResponseError("syntax error")
        n = len(data) * 8 // unit
        a, b = to_int(start), to_int(end)
        a, b = max(n + a, 0) if a < 0 else a, max(n + b, 0) if b < 0 else min(b, n - 1)
        return (0, 0) if a > b or a >= n else (a * unit, (b + 1) * unit)

    def _cmd_bitcount(self, key, start=None, end=None, mode="BYTE"):
        if (start is None) != (end is None):
            raise ResponseError("syntax error")
        data = self._bits(key)[1]
        self._touched += len(data) // 64
        if start is None:
            return bin(int.from_bytes(data, "big")).count("1")
        a, b = self._bit_window(data, start, end, mode)
        value = int.from_bytes(data, "big") >> (len(data) * 8 - b) if b else 0
        return bin(value & ((1 << (b - a)) - 1)).count("1")

    def _cmd_bitpos(self, key, bit, start=None, end=None, mode="BYTE"):
        if bit not in ("0", "1"):
            raise ResponseError("The bit argument must be 1 or 0.")
        data = self._bits(key)[1]
        self._touched += len(data) // 64
        if not data:
            return 0 if bit == "0" else -1
        a, b = self._bit_window(data, "0" if start is None else start, "-1" if end is None else end, mode)
        text = bin(int.from_bytes(data, "big"))[2:].zfill(len(data) * 8)[a:b]
        found = text.find(bit)
        if found >= 0:
            return a + found
        # Why past the end for a 0 with no end given: the string is read as padded with zeros
        return len(data) * 8 if bit == "0" and end is None and b > a else -1

    def _cmd_bitop(self, operation, target, keys):
        op = operation.upper()
        if op not in ("AND", "OR", "XOR", "NOT") or not keys or (op == "NOT" and len(keys) != 1):
            raise ResponseError("BITOP NOT must be called with a single source key." if op == "NOT" else "syntax error")
        inputs = [self._bits(k)[1] for k in keys]
        size = max(map(len, inputs))
        self._touched += size // 64
        numbers = [int.from_bytes(d.ljust(size, b"\0"), "big") for d in inputs]
        value = numbers[0] ^ ((1 << (size * 8)) - 1) if op == "NOT" else numbers[0]
        for n in numbers[1:]:
            value = value & n if op == "AND" else value | n if op == "OR" else value ^ n
        if target in self._data:
            self._delete(target)
        if size:
            text = from_bytes(value.to_bytes(size, "big"))
            self._add(target, "string", text, string_bytes(text))
        return size
