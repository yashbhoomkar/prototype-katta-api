"""Cloud provider libraries (`katta.azure`, later `katta.aws` and `katta.gcp`), 23-LLD-JUDGE-PLAN.md section 13.

Why facades and no new simulators: every call becomes a call to the same part the generic client uses, through
World.call_part, so the meter, faults, race runner and tests see it. Only names, shapes and errors are the SDK's.

Why nothing here is imported by the world until a reader's file names a library: a design that uses none must load,
run and trace exactly as before.
"""

# Why one table of the clouds' names: build errors and run-time errors must say the same words.
CLOUD_NAMES = {"aws": "an AWS", "azure": "an Azure", "gcp": "a Google Cloud", "generic": "a generic (no cloud)"}


def wrong_provider(provider, what, part, kind_of_part, generic_call):
    """Why one sentence shared by the build check and the clients: a library on another cloud's part must name the
    library that does work there, wherever the reader meets it."""
    mine = CLOUD_NAMES[provider].split(" ", 1)[1]
    words = CLOUD_NAMES.get(kind_of_part, "another cloud's")
    return (f"{what} is in {part}, {words} part: {mine} libraries work only on {mine} parts. Use `from katta import "
            f"{generic_call}` there, or draw {CLOUD_NAMES[provider]} part")


def topic_of(endpoint, namespace_topic):
    """The Event Grid topic a client names: `namespace_topic`, or the first label of a Basic topic's endpoint. Why
    here: the client and the build check must read it the same way, and the check loads no library."""
    if namespace_topic:
        return namespace_topic
    text = str(endpoint)
    host = text.split("://", 1)[-1].split("/", 1)[0]
    return host.split(".", 1)[0]


def part_provider(spec):
    """The cloud a part was drawn as, from the canvas component id ("azure.blob-storage"), or None when the host did
    not send one. Why None means "any": the web adds `component` after this, and until then nothing can be refused."""
    component = spec.get("component")
    if not isinstance(component, str) or not component:
        return None
    return component.split(".", 1)[0] if "." in component else "generic"
