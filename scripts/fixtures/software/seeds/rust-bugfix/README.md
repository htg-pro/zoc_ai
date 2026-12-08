# rust-bugfix

Fix exclusive event pagination: an after cursor excludes that sequence, including u64::MAX without overflow. Preserve page limits, empty input and cloned return values. Change only src/lib.rs.

Run the external protected Python verifier command supplied by the qualification harness. Tests and verifier live outside this repository. Tests, configuration and verifier are immutable. No package installation or network is required.
