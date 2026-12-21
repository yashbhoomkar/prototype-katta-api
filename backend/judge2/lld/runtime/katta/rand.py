"""Seeded randomness for one world: named, independent streams, plus seeded uuid4 and token helpers.

Why named streams: if every draw came from one generator, adding one `random()` call in one part would shift
every number drawn after it in every other part, and a harmless refactor would change every trace. Each stream is
derived from (world seed, stream name) alone, so streams never affect each other.
"""

import base64
import hashlib
import random
import uuid


class Rand:
    def __init__(self, seed):
        # Why only int or str: they have one stable text form, so the same seed means the same streams on
        # every platform (a float or a tuple has none we want to depend on). bool is refused as a typo.
        if type(seed) not in (int, str):
            raise TypeError("the world seed must be an int or a str")
        self._seed = seed
        self._streams = {}

    @property
    def seed(self):
        return self._seed

    def _stream_seed(self, name):
        # Why sha256 of "seed/name": the stream's start depends on both and on nothing else, and sha256 is
        # stable across Python versions (unlike `hash()`, which is randomised per process).
        digest = hashlib.sha256(f"{type(self._seed).__name__}:{self._seed}/{name}".encode()).digest()
        return int.from_bytes(digest, "big")

    def stream(self, name):
        """The stream called `name`; the same object on every call, created on first use."""
        stream = self._streams.get(name)
        if stream is None:
            stream = random.Random(self._stream_seed(name))
            self._streams[name] = stream
        return stream

    # Why state and restore (L5): the race runner replays a request and must give it the same draws it got the first
    # time, then hand the world back the streams as they really are. The same random.Random objects are kept, because
    # the facades (`random.random`, `secrets`) hold bound methods of them.
    def state(self):
        """Every stream's state, by name."""
        return {name: stream.getstate() for name, stream in self._streams.items()}

    def restore(self, saved):
        """Put every stream back to `saved`; a stream created since then goes back to its starting state."""
        for name, stream in self._streams.items():
            if name in saved:
                stream.setstate(saved[name])
            else:
                # Why reseed instead of deleting: someone may hold the object; its start state is a pure function of
                # (seed, name), so reseeding is exactly "it was never drawn from".
                stream.seed(self._stream_seed(name))

    def stream_objects(self):
        """The stream objects themselves. Why: the race memory snapshot must leave the world's streams alone."""
        return list(self._streams.values())

    def uuid4(self):
        # Why version 4 bits on a seeded 128-bit draw: it looks and parses like a real uuid4 but is repeatable.
        return uuid.UUID(int=self.stream("uuid4").getrandbits(128), version=4)

    def token_bytes(self, nbytes=32):
        if type(nbytes) is not int or nbytes < 0:
            raise ValueError("nbytes must be a non-negative int")
        if nbytes == 0:
            return b""
        return self.stream("token").getrandbits(8 * nbytes).to_bytes(nbytes, "big")

    def token_hex(self, nbytes=32):
        return self.token_bytes(nbytes).hex()

    def token_urlsafe(self, nbytes=32):
        # Why strip '=': the real `secrets.token_urlsafe` returns no padding, and readers may slice the result.
        return base64.urlsafe_b64encode(self.token_bytes(nbytes)).rstrip(b"=").decode("ascii")
