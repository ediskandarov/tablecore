# Scope: what the engine does not do

tablecore owns Metadata, storing and normalizing Values by Field type, Operations on schema and data, queries, Links, and its own system migrations inside a Document. Everything else belongs to the Host application: which Document to open (one per workspace, per base, or otherwise), tenants, End user accounts, auth and permissions, HTTP and WebSocket transport, any shared database such as users or billing, UI, and orchestrating migrations across many Documents.
