# Future Features

- [ ] **Bidirectional sync / conflict detection** — Compare mtimes and detect conflicts when both sides change.
- [ ] **`.syncignore` file support** — Per-project ignore files (like `.gitignore`) instead of only config-based patterns.
- [ ] **Glob pattern matching** — Use `picomatch` for proper glob support in `shouldIgnore()` (e.g., `src/**/*.test.js`).
- [ ] **Dry-run mode** — `--dry-run` flag to preview what would be synced without transferring.
- [ ] **Status dashboard** — Show upload progress, queue size, connection state, and transfer speed in a persistent terminal UI.
- [ ] **File size/type filtering** — Skip files above a size threshold or with certain extensions.
- [ ] **Transfer logging/history** — Write a `.sync-log` with timestamps and outcomes for debugging.
- [ ] **Watch multiple paths** — Support an array of `local_path` entries mapping to different remote paths.
- [ ] **Rename detection** — Detect `unlink` + `add` pairs from renames and use remote rename instead of delete+upload.
- [ ] **Checksum-based sync** — Use MD5/SHA to detect same-size-but-different-content files instead of size-only comparison.
- [ ] **Config validation** — Schema validation with clear error messages for missing/invalid fields.
- [ ] **`--watch` flag** — Separate watch mode from default; allow one-shot sync without watching.
- [ ] **Windows signal handling** — Add `process.on('exit')` fallback since `SIGINT`/`SIGTERM` aren't reliable on Windows.
