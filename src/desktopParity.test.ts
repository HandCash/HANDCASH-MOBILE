import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('vite config shares Desktop publicDir so flags and brand icons resolve on Mobile', () => {
  const viteConfig = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8')
  assert.match(viteConfig, /publicDir:\s*path\.join\(DESKTOP_ROOT,\s*'public'\)/)
})

test('index.html matches Desktop dark-first initial paint and brand icon links', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
  assert.match(html, /<html\b[^>]*class="[^"]*\bdark\b[^"]*"/)
  assert.match(html, /<meta\s+name="color-scheme"\s+content="dark"\s*\/>/)
  assert.match(html, /<meta\s+id="hc-theme-color"\s+name="theme-color"\s+content="#000000"\s*\/>/)
  assert.match(html, /href="\/brand\/handcash-mark-green\.png"/)
  assert.match(html, /href="\/favicon\.ico"/)
})
