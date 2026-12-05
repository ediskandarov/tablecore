# Guarantee 4: Metadata and physical schema consistency

Status: needs-triage

> Every live Table in `_tables` has its SQL table and every live Field in `_fields` its Column under the same Name; every soft-deleted one keeps its renamed table or Column until the Journal is pruned past its deletion; no other user table or Column exists.

Implements the schema Operations in [Operations](operations.md).
