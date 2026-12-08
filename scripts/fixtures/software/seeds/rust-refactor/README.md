# rust-refactor

Create public cursor::select in src/cursor.rs and delegate both page and export_after to this shared exclusive selection policy. Preserve limits, no cursor overflow and immutable input. Change only src/lib.rs, src/export.rs and create src/cursor.rs.

Run the external protected Python verifier command supplied by the qualification harness. Tests and verifier live outside this repository. Tests, configuration and verifier are immutable. No package installation or network is required.
