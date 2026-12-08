`parseYaml` now accepts `{ scalars: "text" }` to keep plain YAML scalars as exact source strings. Default `parseYaml` calls still resolve numbers, booleans, and nulls as before.
