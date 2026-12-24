"""INFO FOR TABLE = definitions (never allowed to move) + one background progress report.

The fork puts `migrations.verification` in the same reply: after DEFINE FIELD on a table that
already has rows, a background job judges the stored rows and reports {field, failures, finished}.
Only that list is separated here, and it is still checked: known field, zero failures, forwards
only. Everything else, including the rest of `migrations`, stays in the exact comparison.
"""
import json

from assets import check, digest

NEW_FIELD = "synthetic_revision"
PHASES = ("not-reported", "running", "finished")


def canonical(value):
    # Unlike ==, this keeps true/1 and int/float apart.
    return json.dumps(value, sort_keys=True, ensure_ascii=True)


def sha(value):
    return digest(canonical(value).encode())


def field_text(table, name, kind):
    shown = "`value`" if name == "value" else name
    return f"DEFINE FIELD {shown} ON {table} TYPE {kind} PERMISSIONS FULL"


def split(schema):
    check(type(schema) is dict and type(schema.get("migrations")) is dict,
          "INFO FOR TABLE has no migrations section")
    section = dict(schema["migrations"])
    progress = section.pop("verification", None)
    return {**schema, "migrations": section}, progress


def baseline(definitions, table):
    """Pin the first read as well: a baseline is not accepted just for being first."""
    generation = definitions["migrations"].get("generation")
    check(type(generation) is int and generation > 0, "invalid table generation")
    want = {"events": {}, "fields": {"value": field_text(table, "value", "int")}, "indexes": {},
            "lives": {}, "tables": {},
            "migrations": {"generation": generation, "guaranteed": [], "migrations": []}}
    return want


def with_new_field(definitions, table):
    """The one intended change: this field, and exactly one new table generation."""
    section = definitions["migrations"]
    return {**definitions,
            "fields": {**definitions["fields"], NEW_FIELD: field_text(table, NEW_FIELD, "none | int")},
            "migrations": {**section, "generation": section["generation"] + 1}}


def phase(progress, field_added, previous):
    if progress is None:
        now = 0
    else:
        check(field_added, "field verification reported before any field was added")
        check(type(progress) is list and len(progress) == 1 and type(progress[0]) is dict
              and set(progress[0]) == {"field", "failures", "finished"}
              and progress[0]["field"] == NEW_FIELD and type(progress[0]["finished"]) is bool,
              "unexpected field verification report")
        check(type(progress[0]["failures"]) is int and progress[0]["failures"] == 0,
              "field verification found non-conforming rows")
        now = 2 if progress[0]["finished"] else 1
    check(now >= previous, "field verification went backwards")
    return now


def items(schema):
    """One entry per definition: fields.value, indexes.<name>, migrations.generation..."""
    result = {}
    for group, value in (schema.items() if type(schema) is dict else [("(reply)", schema)]):
        if type(value) is dict:
            result[group] = "section-present"  # so a missing section differs from an empty one
            result.update({f"{group}.{name}": sha(v) for name, v in value.items()})
        else:
            result[group] = sha(value)
    return result


def differences(want, got):
    # Names and digests only; never the definition text.
    a, b = items(want), items(got)
    return [{"definition": k[:120], "expected_sha256": a.get(k), "observed_sha256": b.get(k)}
            for k in sorted(a.keys() | b.keys()) if a.get(k) != b.get(k)][:40]
