# Why the number beside the class: code branches on both (ENOTEMPTY and ENOTDIR are different mistakes)
def code(f):
    try:
        return f()
    except OSError as e:
        return [type(e).__name__, e.errno]


# Why one helper each: most cases only need to put a file there and read it back
def put(path, text, mode="w"):
    with fs.open(path, mode) as f:
        f.write(text)


def get(path, mode="r"):
    with fs.open(path, mode) as f:
        return f.read()
