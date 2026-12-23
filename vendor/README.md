# Vendored Minnex libraries

Packed with `pnpm pack` from `minnex.core` at commit `1e905c69788bee0e03a1fe07e83068ba4459f435` after `pnpm build` in each package. They are MIT licensed. Replace them with the published packages when `minnex.core` publishes them.

| File | Package | SHA-256 |
|---|---|---|
| tjalve-minnex-facts-0.1.0.tgz | @tjalve/minnex-facts: claims, joins, combining with provenance, corrections, the change feed | fb0b984b578e8eec3a28b3d1cfcd2547c8d757c830ffbfa8133f9ce3b959953b |
| tjalve-minnex-schema-0.4.0.tgz | @tjalve/minnex-schema: fact ids, corrections, the JSON Lines export | c0ead8e1be05677769354f807178658ffec004df3b7725a6c500f5ad777ed699 |
| tjalve-minnex-sqlite-0.1.1.tgz | @tjalve/minnex-sqlite: SQLite with WAL and migrations (node:sqlite) | 6657043fceab4580ef0f05533d8e4872ec7792f078fd8987f63cd0bac3b99812 |
| tjalve-minnex-storage-1.0.0.tgz | @tjalve/minnex-storage: folders, the data folder rule, the app lock | 579e790221c6fb2d2693aa69c91fe60f27677560fa3ae79a422fa17d5a421812 |
| tjalve-minnex-surfaces-0.1.0.tgz | @tjalve/minnex-surfaces: capabilities, HTTP API, MCP, CLI, app record | 5a9990817689764416aabe0b6eb604b4ac4ffcd2f7a6d55d5af9ee89abffca41 |

Check them with `sha256sum vendor/*.tgz`.
