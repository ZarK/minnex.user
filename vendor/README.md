# Vendored Minnex libraries

Packed with `pnpm pack` from `minnex.core` at commit `bc6f52c0bde67ecd04df144154f74d42455ac969` after `pnpm build` in each package. They are MIT licensed. Replace them with the published packages when `minnex.core` publishes them.

| File | Package | SHA-256 |
|---|---|---|
| tjalve-minnex-facts-0.1.0.tgz | @tjalve/minnex-facts: claims, joins, combining with provenance, corrections, the change feed | 98ef4b971cdf1373db0f19e40c5ad53557cf183fb46ebe04d3c756405d293c6c |
| tjalve-minnex-schema-0.4.0.tgz | @tjalve/minnex-schema: fact ids, corrections, the JSON Lines export | a53afb5e7a3c3c5f3ccece121b0d4a5b880fb8a81a926d647a42a2313c5e1923 |
| tjalve-minnex-sqlite-0.1.1.tgz | @tjalve/minnex-sqlite: SQLite with WAL and migrations (node:sqlite) | 2de580f90f8696a84243e27dcd2f66b26d272928e0153f50da15368685ae9d57 |
| tjalve-minnex-storage-1.0.0.tgz | @tjalve/minnex-storage: folders, the data folder rule, the app lock, migration snapshots, and storage contracts | 78791d76d507620faae3a84bdd9c431acdb7d064fefa3a791712cf737ba715bc |
| tjalve-minnex-surfaces-0.1.0.tgz | @tjalve/minnex-surfaces: capabilities, HTTP API, MCP, CLI, app record | b7823e4a7ebce4fcbc720e823388238fdbe509b225ba9f7304da3995eabe3f86 |

Check them with `sha256sum vendor/*.tgz`.
