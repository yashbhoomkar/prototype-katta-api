# Names both sides use in the cases.
towns = db.collection("towns")

def seed():
    for i, d in [("a", {"n": 5, "s": "x", "tags": ["r", "g"], "m": {"k": 1}}), ("b", {"n": 3, "s": "y", "tags": ["g"]}),
                 ("c", {"n": 7, "s": "x"}), ("d", {"s": "z"}), ("e", {"n": "9", "s": "x"}), ("f", {"n": None})]:
        towns.document(i).set(d)
    return 6


def ids(query):
    return [s.id for s in query.stream()]


def where(*f):
    return towns.where(filter=FieldFilter(*f))
