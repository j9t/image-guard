import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert'
import { simpleGit } from 'simple-git'
import { testFolder, imageGuardScript, resetRecord } from './helpers.js'

resetRecord()

describe('SVG files', () => {
  const run = (args, options = {}) => spawnSync(process.execPath, [imageGuardScript, ...args], { encoding: 'utf8', cwd: tempDir, ...options })

  let tempDir
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-svg-'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const write = (name, content) => {
    const file = path.join(tempDir, name)
    fs.writeFileSync(file, content)
    return file
  }

  test('Leaves SVG files alone without `--svg`', () => {
    fs.copyFileSync(path.join(testFolder, 'test.svg'), path.join(tempDir, 'test.svg'))
    const before = fs.statSync(path.join(tempDir, 'test.svg'))
    const { stdout } = run([])

    assert.strictEqual(fs.statSync(path.join(tempDir, 'test.svg')).mtime.getTime(), before.mtime.getTime())
    assert.match(stdout, /There were no images to compress\./)
    assert.doesNotMatch(stdout, /svg/)
  })

  test('Compresses SVG files with `--svg`, removing comments and editor data', () => {
    const file = path.join(tempDir, 'test.svg')
    fs.copyFileSync(path.join(testFolder, 'test.svg'), file)
    const sizeBefore = fs.statSync(file).size
    const { stdout, status } = run(['--svg'])
    const output = fs.readFileSync(file, 'utf8')

    assert.strictEqual(status, 0)
    assert.match(stdout, /\(Search pattern: .*svg/)
    assert.match(stdout, /Compressed test\.svg/)
    assert.ok(output.length < sizeBefore, 'SVG file should be smaller')
    assert.doesNotMatch(output, /<!--|inkscape|sodipodi|<metadata/)
    assert.match(output, /viewBox="0 0 64 64"/)
    assert.match(output, /<title id="title1">Test<\/title>/)
  })

  test('Keeps what CSS, JavaScript, other files, and assistive technology may rely on', () => {
    const file = write('icon.svg', `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" role="img" aria-labelledby="icon-title">
  <title id="icon-title">Icon</title>
  <g id="layer-unreferenced">
    <rect id="box" class="js-box" x="2" y="2" width="16" height="16" fill="#336699"/>
    <ellipse cx="10" cy="10" rx="4" ry="4" fill="#ffffff"/>
  </g>
  <circle id="state-active" cx="10" cy="10" r="2" fill="#ff0000" style="display: none"/>
  <g id="slot-empty"/>
  <text id="label-empty" x="2" y="10"/>
</svg>
`)
    run(['--svg', 'icon.svg'])
    const output = fs.readFileSync(file, 'utf8')

    for (const id of ['icon-title', 'layer-unreferenced', 'box', 'state-active', 'slot-empty', 'label-empty']) {
      assert.match(output, new RegExp(`id="${id}"`), `ID ${id} should be kept`)
    }
    assert.match(output, /role="img"/)
    assert.match(output, /aria-labelledby="icon-title"/)
    assert.match(output, /class="js-box"/)
    assert.match(output, /<rect /, 'Shapes should not become paths')
    assert.match(output, /<ellipse /, 'Ellipses should not become circles')
    assert.match(output, /<circle id="state-active"/, 'Hidden elements should be kept')
  })

  test('Keeps style rules for classes and IDs the SVG file doesn’t use itself', () => {
    const file = write('styled.svg', `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">
  <style>
    .is-active { fill: #ff0000; }
    #added-later { stroke: #000000; }
  </style>
  <rect x="0" y="0" width="20" height="20"/>
</svg>
`)
    run(['--svg', 'styled.svg'])
    const output = fs.readFileSync(file, 'utf8')

    assert.match(output, /\.is-active/)
    assert.match(output, /#added-later/)
  })

  test('Keeps SVG files whose compression would visibly change them', () => {
    // Rounding to three decimals would grow the square by 4% on each side
    const content = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 0.01 0.01">
  <!-- Comment -->
  <path d="M 0.0004 0.0004 H 0.0096 V 0.0096 H 0.0004 Z" fill="#000000"/>
</svg>
`
    const file = write('tiny.svg', content)
    const { stdout, status } = run(['--svg', 'tiny.svg'])

    assert.strictEqual(status, 0)
    assert.match(stdout, /Skipped tiny\.svg \(compression would visibly change it\)/)
    assert.strictEqual(fs.readFileSync(file, 'utf8'), content)
  })

  test('Compresses SVG files too large to render at their own size', () => {
    // 51,500 by 51,500 pixels exceed sharp’s limit, and 72 × 512 / 51,500 its lowest density
    const file = write('large.svg', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 51500 51500">
  <!-- Comment -->
  <rect x="0" y="0" width="51500.000" height="25750.000" fill="#336699"/>
</svg>
`)
    const sizeBefore = fs.statSync(file).size
    const { stdout, status } = run(['--svg', 'large.svg'])

    assert.strictEqual(status, 0)
    assert.match(stdout, /Compressed large\.svg/)
    assert.ok(fs.statSync(file).size < sizeBefore)
  })

  test('Skips corrupt SVG files', () => {
    const content = '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>'
    const file = write('broken.svg', content)
    const { stdout, status } = run(['--svg', 'broken.svg'])

    assert.strictEqual(status, 0)
    assert.match(stdout, /Skipped broken\.svg \(corrupt file\)/)
    assert.strictEqual(fs.readFileSync(file, 'utf8'), content)
  })

  test('Skips SVG files in encodings other than UTF-8', () => {
    const content = Buffer.concat([
      Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?>\n<!-- Comment -->\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><title>'),
      Buffer.from([0xe4]),
      Buffer.from('</title><rect width="10" height="10"/></svg>\n')
    ])
    const file = write('latin1.svg', content)
    const { stdout } = run(['--svg', 'latin1.svg'])

    assert.match(stdout, /Skipped latin1\.svg \(encoding other than UTF-8\)/)
    assert.deepStrictEqual(fs.readFileSync(file), content)
  })

  test('Skips SVG files in encodings other than UTF-8, declared however late', () => {
    const content = Buffer.concat([
      Buffer.from(`<?xml version="1.0"${' '.repeat(300)}encoding="ISO-8859-1"?>\n<!-- Comment -->\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><title>`),
      Buffer.from([0xe4]),
      Buffer.from('</title><rect width="10" height="10"/></svg>\n')
    ])
    const file = write('latin1-late.svg', content)
    const { stdout } = run(['--svg', 'latin1-late.svg'])

    assert.match(stdout, /Skipped latin1-late\.svg \(encoding other than UTF-8\)/)
    assert.deepStrictEqual(fs.readFileSync(file), content)
  })

  test('Skips SVG files in encodings other than UTF-8, undeclared', () => {
    const content = Buffer.concat([
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><!-- Comment --><title>'),
      Buffer.from([0xe4]),
      Buffer.from('</title><rect width="10" height="10"/></svg>\n')
    ])
    const file = write('latin1-undeclared.svg', content)
    const { stdout } = run(['--svg', 'latin1-undeclared.svg'])

    assert.match(stdout, /Skipped latin1-undeclared\.svg \(encoding other than UTF-8\)/)
    assert.deepStrictEqual(fs.readFileSync(file), content)
  })

  test('Skips SVG files in UTF-16 without a byte order mark or an XML declaration', () => {
    const content = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><!-- Comment --><rect width="10" height="10"/></svg>', 'utf16le')
    const file = write('utf16.svg', content)
    const { stdout } = run(['--svg', 'utf16.svg'])

    assert.match(stdout, /Skipped utf16\.svg \(encoding other than UTF-8\)/)
    assert.deepStrictEqual(fs.readFileSync(file), content)
  })

  test('Skips SVG files processed in an earlier run', () => {
    fs.copyFileSync(path.join(testFolder, 'test.svg'), path.join(tempDir, 'test.svg'))
    run(['--svg'])
    const { stdout } = run(['--svg'])

    assert.match(stdout, /Skipped test\.svg \(already processed\)/)
  })

  test('Compresses and stages staged SVG files with `--svg`', async () => {
    const git = simpleGit(tempDir)
    await git.init()
    fs.copyFileSync(path.join(testFolder, 'test.svg'), path.join(tempDir, 'test.svg'))
    await git.add('.')
    const { stdout } = run(['--staged', '--svg', '--no-cache'])

    assert.match(stdout, /Compressed test\.svg/)
    assert.strictEqual(await git.raw(['diff', '--name-only']), '', 'Nothing should be left unstaged')
  })
})