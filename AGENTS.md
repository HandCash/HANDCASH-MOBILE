# HandCash Mobile — agent instructions

**Audience:** Cursor, Claude Code, Copilot, and other coding agents.  
**Product:** Official HandCash Mobile wallet (`io.handcash.mobile`).

## Shell transition: hybrid Capacitor → pure-Rust `aeon-native`

Two mobile layers coexist during the transition on `HANDCASH-DESKTOP`'s `rust` branch:

1. **Shipping transitional shell (this repo — Capacitor + `handcash-mobile-ffi`):**
   - Mounts `@handcash/wallet-ui` (`../HANDCASH-DESKTOP/src`) inside Capacitor WebView with a thin `window.handcash` bridge (`src/bridge.ts`, `native-android/*.java`, `native-ios/*.swift`).
   - Bundles the headless pure-Rust runtime (`libhandcash_mobile.so` via `HANDCASH-DESKTOP/native-desktop/crates/handcash-mobile-ffi/`) bridged by `HandCashRustPlugin.java` and `src/rustEngineNative.ts` for SQLite WAL toolbox storage and engine passes.
   - Stays the shipping mobile shell until pure-Rust mobile achieves upgrade-safe parity and passes hardware + crypto sign-off.
2. **Pure-Rust target (`handcash-mobile-app` on `aeon-native`):**
   - Lives in `../HANDCASH-DESKTOP/native-desktop/crates/handcash-mobile-app/` (Taffy + Parley + Vello/wgpu via `aeon-native`, `GameActivity` `cdylib` on Android, `staticlib` on iOS; zero WebView for wallet UI).
   - Plan and phased delivery ledger: `../HANDCASH-DESKTOP/docs/ledgers/rust-mobile-plan.md`.
   - Shared platform traits: `../HANDCASH-DESKTOP/native-desktop/crates/handcash-platform/`.

Never fork shared wallet UI panels into `HANDCASH-MOBILE`. See `docs/handcash-three-parts.md`.

## Upgrade & storage invariants (mandatory)

- **Preserve existing user vaults in place.**
  - Android: `user_data_dir = Context.getFilesDir()`, `durable_dir = getFilesDir()/durable`, `brc39_archive_dir = getNoBackupFilesDir()/brc39-archive`.
  - iOS: `Application Support/durable` (`isExcludedFromBackup = true`).
- **Keep `idbToRustSqliteMigrator` fail-closed (`src/idbToRustSqliteMigrator.ts`).**
  - Never delete legacy IndexedDB during upgrade.
  - Never overwrite an already-populated Rust SQLite identity.
  - Verify full BRC-38 fact equivalence (`identityKey`, `chain`, table counts excluding `syncStates`, spendable sats, spendable outpoints, transaction states) before writing `handcash.walletEngine.rustMigrated.v1.<identityKey>`.
  - On `no-idb-data`, leave the marker unset so the caller falls back to `recomposeWallet` (`history-before-handover`).
- **Keystore alias separation (Android):**
  - `DeviceAuthPlugin` / `AndroidDeviceAuth` owns biometric/passcode unlock aliases `handcash_device_unlock_v3` (fallback `v2`, `v1`) and `SharedPreferences("handcash_device_auth")`.
  - `HandCashRustPlugin` / `AndroidKeychainSealer` owns the separate non-auth-bound AES-256-GCM vault seal key `handcash_vault_seal_v1` (`SharedPreferences("handcash_vault_seal")`). Never mix them, and never create or overwrite the seal key during `unseal`.
- **BRC-249 account-holding & suspension freshness:**
  - Flush `DurableStore` + SQLite WAL on pause/stop; treat suspend gaps `> 15 s`, lock, switch, or reconnect as a gap so `spendGuard` runs `ensure_holding_fresh` before spending.

## UI-core pin & signing

- `ui-core-source.json` pins the exact `HANDCASH-DESKTOP` commit and version. `scripts/assert-ui-core.mjs` fails closed if Desktop is missing, versions disagree, or the Desktop worktree is dirty (use `ALLOW_DIRTY_UI_CORE=1` only for local experiments).
- Do not ship lab/debug APKs. Production Android APKs must match `applicationId = "io.handcash.mobile"`, monotonic `versionCode`, and v3 signing lineage (`native-android/signing-lineage.bin`).
- Distribute Android user updates via published GitHub Releases (not raw CI artifacts). Do not rebuild an already-verified signed APK just to publish it.
- Coordinate before editing shared `HANDCASH-DESKTOP/native-desktop/` crates or running full Cargo builds while sibling Desktop chats are active.

## Commands

```bash
npm run assert:ui-core   # verify Desktop pin + typecheck UI core
npm test                 # Node unit/contract tests (incl. idbToRustSqliteMigrator)
npm run typecheck        # tsc --noEmit on Mobile shell
npm run build            # build wallet-engine + typecheck + vite build
bash scripts/build-apk.sh
```
