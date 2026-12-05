# Physical names are generated ids, and everything references by id

Tables and Fields get immutable engine-generated Physical names (`t_…`, `f_…`); Names live only in Metadata. A rename needs no DDL, and because formulas, filters and views reference Fields by id, a rename breaks nothing. SQL identifiers cannot be bound as parameters, so the only identifiers put into SQL are Physical names that pass a pattern check (e.g. `^f_[a-z0-9]+$`), and Values are always bound parameters: this is the engine's only defense against injection through names.
