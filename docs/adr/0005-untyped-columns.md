# Columns are declared without a type

Columns have no declared SQL type (BLOB affinity); the engine's type registry defines each Field type and its Normalization. SQLite has no `ALTER COLUMN TYPE`, and a declared type gives a Column an affinity under which SQLite silently converts Values (`'10'` stored as `10`). Without it nothing converts behind the engine's back, and the engine itself keeps each Column to a single storage class plus `NULL`, because values of different classes compare and sort differently.
