---
name: cargo-tests-before-release
when: shipping, tagging, or cutting a HandCash Mobile or Desktop release
---
Before cutting, tagging, or shipping a release, give the user the exact targeted `cargo test` command for the changed crates and wait for them to confirm it passes (coding chats cannot run Cargo directly). Hold release dispatch and tag pushes until the user reports passing Cargo tests.
