"""The GQL queries of Spanner Graph that the graph part can answer, rewritten into its openCypher subset.

Answered: `GRAPH name` then MATCH, WHERE, RETURN, ORDER BY and LIMIT, with @parameters. Refused with a reason: every
write (Spanner writes a graph through its tables, which the graph part does not have), quantified paths, and patterns
where GQL would use one edge twice and openCypher would not, so no path can silently go missing from an answer.
"""

import re

# Why one pattern: text inside quotes must not be read as GQL
# Comments too: a bracket or a comma inside one must not change what the pattern checks below see
_TOKEN = re.compile(r"""//[^\n]*|/\*.*?\*/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`[^`]*`|@\w+|\w+|!=|\s+|.""", re.S)
QUERY = re.compile(r"\s*GRAPH\s+(?:`[^`]+`|\w+)\s+", re.I)
_OTHER = frozenset("CREATE MERGE SET DELETE DETACH INSERT UPDATE WITH OPTIONAL NEXT LET FILTER FOR UNION CALL".split())
_CLAUSE = frozenset("MATCH WHERE RETURN ORDER LIMIT".split())


class Refused(Exception):
    """A query this cannot answer as Spanner would; the message says why."""


def to_cypher(gql):
    """The openCypher of a query that starts with `GRAPH name`."""
    out, depth, clause, previous = [], 0, "", ""
    edges, paths, link = [], 1, ""
    for token in _TOKEN.findall(gql[QUERY.match(gql).end():]):
        if token.startswith(("//", "/*")):
            out.append(" ")
            continue
        word = token.upper()
        # Why the word before: `n.set` and `:Filter` are names, not clauses
        if token[0].isalpha() and previous not in (".", ":") and depth == 0:
            if word in _OTHER:
                raise Refused(f"{word} is not simulated: a query is MATCH, WHERE, RETURN, ORDER BY and LIMIT, and the "
                              'graph is written with graph("name")')
            if word in _CLAUSE:
                if clause == "MATCH":
                    _check(edges, paths)
                clause, edges, paths, link = word, [], 1, ""
        if token in "([{":
            if token == "{" and depth == 0 and clause == "MATCH":
                raise Refused("quantified paths like ->{1,3} are not simulated: write each step")
            if token == "(" and depth == 0 and link:
                edges.append("left" if link.startswith("<") else "right" if link.endswith(">") else "both")
                link = ""
            depth += 1
        elif token in ")]}":
            depth -= 1
        elif clause == "MATCH" and depth == 0:
            if token in "<->":
                link += token
            elif token == ",":
                paths += 1
        elif clause == "MATCH" and depth == 1 and token == "*":
            raise Refused("GQL has no * paths, and quantified paths are not simulated: write each step")
        if token[0] == "@":
            token = "$" + token[1:]
        elif token == "!=":
            token = "<>"
        out.append(token)
        if not token.isspace():
            previous = token
    if clause == "MATCH":
        _check(edges, paths)
    return "".join(out)


def _check(edges, paths):
    """Why: GQL may walk one edge twice in a MATCH, openCypher never does; only a chain of one direction cannot."""
    if len(edges) > 1 and (paths > 1 or len(set(edges)) > 1 or "both" in edges):
        raise Refused("a MATCH with more than one edge is simulated only as one path whose arrows point the same way: "
                      "Spanner may use one edge twice in such a pattern and the graph part never does")
