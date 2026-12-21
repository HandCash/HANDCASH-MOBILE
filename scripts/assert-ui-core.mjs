#!/usr/bin/env node
/**
 * Prove Mobile is building against a named pure-Rust Desktop checkout.
 *
 * Writes artifacts/ui-core-pin.json (and optional --out path). Fails closed when
 * the sibling Desktop tree is missing, required Rust mobile crates are absent,
 * versions disagree with ui-core-source.json, or the Desktop worktree is dirty
 * (unless ALLOW_DIRTY_UI_CORE=1).
 */
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const desktopCandidates = [
  process.env.HANDCASH_DESKTOP_DIR,
  path.resolve(mobileRoot, '../HANDCASH-DESKTOP'),
  path.resolve(mobileRoot, '../handcash-desktop'),
].filter(Boolean)
const desktopRoot = desktopCandidates.find((p) => fs.existsSync(p))
const mobilePkgPath = path.join(mobileRoot, 'package.json')

const REQUIRED_RUST_PATHS = [
  'native-desktop/Cargo.toml',
  'native-desktop/crates/handcash-mobile-app/Cargo.toml',
  'native-desktop/crates/handcash-mobile-ffi/Cargo.toml',
  'native-desktop/crates/handcash-platform/Cargo.toml',
]

const args = process.argv.slice(2)
const outIdx = args.indexOf('--out')
const outPath =
  outIdx >= 0 && args[outIdx + 1]
    ? path.resolve(mobileRoot, args[outIdx + 1])
    : path.join(mobileRoot, 'artifacts/ui-core-pin.json')

function die(msg) {
  console.error(`[rust-base] ${msg}`)
  process.exit(1)
}

function git(cwd, cmd) {
  try {
    return execSync(cmd, { cwd, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

if (!desktopRoot) {
  die(`Desktop sibling missing — expected one of:\n${desktopCandidates.join('\n')}`)
}

for (const rel of REQUIRED_RUST_PATHS) {
  const abs = path.join(desktopRoot, rel)
  if (!fs.existsSync(abs)) {
    die(`Required pure-Rust mobile path missing: ${abs}`)
  }
}

const versionFile = path.join(desktopRoot, 'VERSION')
if (!fs.existsSync(versionFile)) {
  die(`Desktop VERSION file missing at ${versionFile}`)
}
const desktopVersion = fs.readFileSync(versionFile, 'utf8').trim()
if (!desktopVersion) {
  die(`Desktop VERSION file is empty at ${versionFile}`)
}

const mobilePkg = JSON.parse(fs.readFileSync(mobilePkgPath, 'utf8'))
const sha = git(desktopRoot, 'git rev-parse HEAD')
const short = git(desktopRoot, 'git rev-parse --short HEAD')
const branch = git(desktopRoot, 'git rev-parse --abbrev-ref HEAD')
const source = JSON.parse(fs.readFileSync(path.join(mobileRoot, 'ui-core-source.json'), 'utf8'))
if (source.gitSha !== sha || source.version !== desktopVersion) {
  die(
    `Desktop source ${desktopVersion} (${short}) differs from ui-core-source.json ${source.version} (${String(source.gitSha).slice(0, 8)}); select and commit the intended base before release.`,
  )
}

const dirty = Boolean(git(desktopRoot, 'git status --porcelain'))
const allowDirty = process.env.ALLOW_DIRTY_UI_CORE === '1'
if (dirty && !allowDirty) {
  die(
    `Desktop worktree is dirty (sha ${short}). Commit/stash Desktop first, or set ALLOW_DIRTY_UI_CORE=1 for a local experiment.`,
  )
}

const pin = {
  schema: 2,
  product: 'handcash-mobile',
  shell: 'aeon-native-rust',
  mobileVersion: mobilePkg.version,
  rustBase: {
    crates: [
      'handcash-mobile-app',
      'handcash-mobile-ffi',
      'handcash-platform',
    ],
    version: desktopVersion,
    gitSha: sha,
    gitShort: short,
    gitBranch: branch,
    dirty,
    path: path.relative(mobileRoot, path.join(desktopRoot, 'native-desktop')),
  },
  builtAt: new Date().toISOString(),
}

fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, `${JSON.stringify(pin, null, 2)}\n`)
console.info(
  `[rust-base] pinned HANDCASH-DESKTOP/native-desktop@${desktopVersion} (${short}${dirty ? ', dirty' : ''}) → ${path.relative(mobileRoot, outPath)}`,
)
