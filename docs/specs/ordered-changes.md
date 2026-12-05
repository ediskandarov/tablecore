# Guarantee 6: Ordered changes

Status: needs-triage

> `seq` strictly increases; the Revision grows by exactly 1 with every schema Operation and never decreases; an Operation with a stale `expectedRevision` is rejected and changes nothing; a client can fetch every schema Operation since a Revision that has not been pruned.

See [Operations](operations.md) and ADR 0010.
