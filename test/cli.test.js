import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { test, describe } from 'node:test'
import assert from 'node:assert'
import { simpleGit } from 'simple-git'
import { allowedFileTypes, testFolder, imageGuardScript, resetRecord, copyFiles, ignoreFiles, isIgnoreCandidate, areImagesCompressed } from './helpers.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

resetRecord()

describe('Image Guard', () => {
  test('Compresses images', () => {
    // Run the script in a completely isolated temporary directory
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-test-'))
    const tempTestFolder = path.join(tempDir, 'test')

    // Copy test files to isolated temp directory
    copyFiles(testFolder, tempTestFolder)

    // Run image-guard from temp directory—only files in “tempDir” will be processed
    const originalCwd = process.cwd()
    let stdout
    try {
      process.chdir(tempDir)
      stdout = execFileSync(process.execPath, [imageGuardScript], { encoding: 'utf8' })
    } finally {
      process.chdir(originalCwd)
    }

    // Check results from the isolated temp files
    const { allCompressed, uncompressedFiles } = areImagesCompressed(tempTestFolder, testFolder)

    // Clean up
    fs.rmSync(tempDir, { recursive: true, force: true })

    if (uncompressedFiles.length > 0) {
      console.log('The following files were not compressed:', uncompressedFiles.join(', '))
    }
    assert.strictEqual(allCompressed, true)
    assert.match(stdout, /Defensive base compression completed\. You saved \d+\.\d{2}\sKB\./)
  })

  test('Ensures files are not modified in dry run', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-dry-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const originalStats = fs.readdirSync(tempTestFolder).sort().map(file => {
      const filePath = path.join(tempTestFolder, file)
      return { file, stats: fs.statSync(filePath) }
    })
    const stdout = execFileSync(process.execPath, [imageGuardScript, '--dry', tempTestFolder], { cwd: os.tmpdir(), encoding: 'utf8' })
    const newStats = fs.readdirSync(tempTestFolder).sort().map(file => {
      const filePath = path.join(tempTestFolder, file)
      return { file, stats: fs.statSync(filePath) }
    })

    fs.rmSync(tempDir, { recursive: true, force: true })

    originalStats.forEach((original, index) => {
      const newFile = newStats[index]
      assert.strictEqual(newFile.file, original.file)
      assert.strictEqual(newFile.stats.size, original.stats.size)
      assert.strictEqual(newFile.stats.mtime.getTime(), original.stats.mtime.getTime())
    })

    // Nothing was saved, so the summary tells what a real run would save
    const [, savings] = stdout.match(/Dry run completed\. Defensive base compression would save (\d+\.\d{2})\sKB\./) ?? []
    assert.ok(Number(savings) > 0, 'Dry run should report the savings of a real run')
    assert.doesNotMatch(stdout, /You saved/)
  })

  test('Reports what a partially failed dry run would save', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-dry-partial-'))
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(tempDir, 'test.png'))
    const fileUnreadable = path.join(tempDir, 'unreadable.png')
    fs.copyFileSync(path.join(testFolder, 'test.png'), fileUnreadable)
    fs.chmodSync(fileUnreadable, 0o000)

    const run = spawnSync(process.execPath, [imageGuardScript, '--dry', tempDir], { cwd: os.tmpdir(), encoding: 'utf8' })

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.strictEqual(run.status, 1)
    const [, savings] = run.stdout.match(/Dry run partially completed \(some tasks failed\)\. Defensive base compression would save (\d+\.\d{2})\sKB\./) ?? []
    assert.ok(Number(savings) > 0, 'Dry run should report the savings of a real run')
    assert.doesNotMatch(run.stdout, /You saved/)
  })

  test('Ignores a single file in both non-staged and staged runs', async () => {
    // Prepare isolated temp directory
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-ignore-one-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    // Pick a known file from fixture folder
    const entries = fs.readdirSync(tempTestFolder).sort().filter(isIgnoreCandidate)
    assert.ok(entries.length >= 2, 'Fixtures must provide one image to ignore and one to process')
    const target = entries[0]
    const tempPath = path.join(tempTestFolder, target)
    // Snapshot the temp copy before running the CLI to ensure equality checks reflect true non-mutation
    const before = fs.statSync(tempPath)

    // Prepare a pre-run snapshot for non-ignored candidates to verify at least one gets compressed
    const preSnapshot = new Map()
    fs.readdirSync(tempTestFolder).sort().forEach(name => {
      if (name === target) return // excluded: explicitly ignored
      if (ignoreFiles.includes(name)) return // excluded: known corrupt fixture
      const ext = path.extname(name).slice(1).toLowerCase()
      if (!allowedFileTypes.includes(ext)) return
      const p = path.join(tempTestFolder, name)
      preSnapshot.set(name, fs.statSync(p))
    })

    // Patterns are relative to the base of each run: The non-staged run walks “tempDir”, the staged run takes its files from the repository in “tempTestFolder”
    const ignoreNonStaged = path.posix.join('test', target)
    const ignoreStaged = target

    // Non-staged: Run with `--ignore=<file>`
    const originalCwd = process.cwd()
    try {
      process.chdir(tempDir)
      execFileSync(process.execPath, [imageGuardScript, `--ignore=${ignoreNonStaged}`], { stdio: 'pipe' })
    } finally {
      process.chdir(originalCwd)
    }

    // Verify the ignored file was not modified (size and mtime unchanged vs. pre-run snapshot)
    const tempStats = fs.statSync(tempPath)
    assert.strictEqual(tempStats.size, before.size)
    assert.strictEqual(tempStats.mtime.getTime(), before.mtime.getTime())

    // Verify at least one non-ignored candidate was compressed in the non-staged run
    let shrunkCount = 0
    for (const [name, statBefore] of preSnapshot) {
      const statAfter = fs.statSync(path.join(tempTestFolder, name))
      if (statAfter.size < statBefore.size) shrunkCount++
    }
    assert.ok(shrunkCount >= 1, 'Expected at least one non-ignored file to be compressed')

    // Staged: Init repo, stage only target and another file, ensure ignore prevents its processing
    const git = simpleGit(tempTestFolder)
    await git.init()
    await git.addConfig('user.name', 'Test User')
    await git.addConfig('user.email', 'test@example.com')
    await git.add('.')

    // Run staged with `ignore`
    const stagedOutput = execFileSync(process.execPath, [imageGuardScript, '--staged', `--ignore=${ignoreStaged}`], { cwd: tempTestFolder, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

    // The staged run must have had files to work on, or the ignore check below proves nothing
    assert.doesNotMatch(stagedOutput, /There were no images to compress\./)

    // Check file still not modified compared to its current state (size should not shrink due to ignore)
    const afterStats = fs.statSync(tempPath)
    assert.strictEqual(afterStats.size, tempStats.size)
    assert.strictEqual(afterStats.mtime.getTime(), tempStats.mtime.getTime())

    // Cleanup
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Ignores multiple patterns and directories, case-insensitively', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-ignore-multi-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    // Create a subdirectory to simulate directory ignore
    const subDir = path.join(tempTestFolder, 'Assets')
    fs.mkdirSync(subDir, { recursive: true })
    // Copy one file into subdir
    const oneFile = fs.readdirSync(tempTestFolder).sort().find(isIgnoreCandidate)
    assert.ok(oneFile, 'Fixtures must provide an image to ignore')
    fs.copyFileSync(path.join(tempTestFolder, oneFile), path.join(subDir, oneFile))

    // Build ignore list: specific file and directory (case-insensitive path)
    const ignoreArg = `--ignore=test/${oneFile},test/assets/`

    // Snapshot the file placed in ignored directory, before running the CLI
    const preInside = fs.statSync(path.join(subDir, oneFile))

    // Snapshot before running CLI for file-level ignore check
    const preIgnored = fs.statSync(path.join(tempTestFolder, oneFile))

    // Build a pre-run snapshot of candidates that are not ignored
    const preSnapshot = new Map()
    fs.readdirSync(tempTestFolder).sort().forEach(name => {
      // Exclude the explicitly ignored file and anything inside the ignored directory
      if (name === oneFile) return
      if (ignoreFiles.includes(name)) return // exclude corrupt fixture
      const ext = path.extname(name).slice(1).toLowerCase()
      if (!allowedFileTypes.includes(ext)) return
      const p = path.join(tempTestFolder, name)
      preSnapshot.set(name, fs.statSync(p))
    })

    const originalCwd = process.cwd()
    try {
      process.chdir(tempDir)
      execFileSync(process.execPath, [imageGuardScript, ignoreArg], { stdio: 'pipe' })
    } finally {
      process.chdir(originalCwd)
    }

    // Assert ignored file unchanged
    const ignoredCopy = fs.statSync(path.join(tempTestFolder, oneFile))
    assert.strictEqual(ignoredCopy.size, preIgnored.size)
    assert.strictEqual(ignoredCopy.mtime.getTime(), preIgnored.mtime.getTime())

    // Assert that at least one non-ignored file in the root `tempTestFolder` was compressed
    let shrunkCount = 0
    for (const [name, statBefore] of preSnapshot) {
      const statAfter = fs.statSync(path.join(tempTestFolder, name))
      if (statAfter.size < statBefore.size) shrunkCount++
    }
    assert.ok(shrunkCount >= 1, 'Expected at least one non-ignored file to be compressed')

    // Assert file inside ignored directory unchanged, by comparing to its own pre-run snapshot—the original may change
    const inside = fs.statSync(path.join(subDir, oneFile))
    assert.strictEqual(inside.size, preInside.size)
    assert.strictEqual(inside.mtime.getTime(), preInside.mtime.getTime())

    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Ensures quiet mode suppresses per-file logs but keeps summary', () => {
    // Prepare isolated temp directory with test images
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-quiet-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const originalCwd = process.cwd()
    let stdout
    try {
      process.chdir(tempDir)
      stdout = execFileSync(process.execPath, [imageGuardScript, '--quiet'], { encoding: 'utf8' })
    } finally {
      process.chdir(originalCwd)
      fs.rmSync(tempDir, { recursive: true, force: true })
    }

    // Summary should be present
    assert.match(stdout, /Defensive base compression completed\./)
    // Per-file lines like “Compressed <file>” or “Skipped <file>” should be suppressed
    assert.strictEqual(!(/Compressed|Skipped/.test(stdout)), true)
  })

  test('Ensures dry and quiet runs leave no artifacts and do not mutate files', () => {
    // Use isolated temp directory
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-dry-quiet-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    // Snapshot sizes/mtimes
    const before = fs.readdirSync(tempTestFolder).sort().map(file => {
      const filePath = path.join(tempTestFolder, file)
      return { file, stats: fs.statSync(filePath) }
    })

    const originalCwd = process.cwd()
    let stdout
    try {
      process.chdir(tempDir)
      stdout = execFileSync(process.execPath, [imageGuardScript, '--dry', '--quiet'], { encoding: 'utf8' })
    } finally {
      process.chdir(originalCwd)
    }

    // Summary present; no per-file lines
    assert.match(stdout, /Dry run completed\. Defensive base compression would save/)
    assert.strictEqual(!(/Compressed|Skipped/.test(stdout)), true)

    // Verify no mutations
    const after = fs.readdirSync(tempTestFolder).sort().map(file => {
      const filePath = path.join(tempTestFolder, file)
      return { file, stats: fs.statSync(filePath) }
    })
    before.forEach((b, i) => {
      const a = after[i]
      assert.strictEqual(a.file, b.file)
      assert.strictEqual(a.stats.size, b.stats.size)
      assert.strictEqual(a.stats.mtime.getTime(), b.stats.mtime.getTime())
    })

    // Ensure no temp or backup artifacts present
    const entries = fs.readdirSync(tempTestFolder)
    const hasTemp = entries.some(name => name.startsWith('.image-guard-'))
    const hasBak = entries.some(name => name.endsWith('.bak'))
    assert.strictEqual(hasTemp, false)
    assert.strictEqual(hasBak, false)

    // Cleanup
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Ensures no .bak files remain after normal compression', () => {
    // Prepare isolated temp directory with test images
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-bak-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const originalCwd = process.cwd()
    try {
      process.chdir(tempDir)
      execFileSync(process.execPath, [imageGuardScript], { stdio: 'pipe' })
    } finally {
      process.chdir(originalCwd)
    }

    const entries = fs.readdirSync(tempTestFolder)
    const hasBak = entries.some(name => name.endsWith('.bak'))
    assert.strictEqual(hasBak, false)

    // Cleanup
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Converts HEIC to AVIF with `--heic-to-avif`', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-heic-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    // Ensure HEIC test fixture exists
    const heicFile = path.join(tempTestFolder, 'test.heic')
    assert.strictEqual(fs.existsSync(heicFile), true, 'HEIC test fixture must exist')

    // Remove pre-existing AVIF so we can verify the conversion actually creates it
    const avifFile = path.join(tempTestFolder, 'test.avif')
    if (fs.existsSync(avifFile)) {
      fs.unlinkSync(avifFile)
    }

    // HEIF files are found through their own extension
    const heifFile = path.join(tempTestFolder, 'other.heif')
    fs.copyFileSync(heicFile, heifFile)

    const originalCwd = process.cwd()
    try {
      process.chdir(tempDir)
      execFileSync(process.execPath, [imageGuardScript, '--heic-to-avif'], { stdio: 'pipe' })
    } finally {
      process.chdir(originalCwd)
    }

    // AVIF should be created by the conversion
    assert.strictEqual(fs.existsSync(avifFile), true, 'AVIF file should be created')
    const avifSize = fs.statSync(avifFile).size
    assert.ok(avifSize > 0, 'AVIF file should not be empty')

    // Lossy AVIF should not be larger than the HEIC source
    const heicSize = fs.statSync(path.join(testFolder, 'test.heic')).size
    assert.ok(avifSize <= heicSize, `AVIF (${avifSize}) should not be larger than HEIC (${heicSize})`)

    // Original HEIC should be deleted
    assert.strictEqual(fs.existsSync(heicFile), false, 'Original HEIC should be deleted')
    assert.strictEqual(fs.existsSync(path.join(tempTestFolder, 'other.avif')), true, 'HEIF file should be converted, too')
    assert.strictEqual(fs.existsSync(heifFile), false, 'Original HEIF should be deleted')

    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Ensures `--keep-heic` preserves original HEIC file', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-keep-heic-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const heicFile = path.join(tempTestFolder, 'test.heic')
    assert.strictEqual(fs.existsSync(heicFile), true, 'HEIC test fixture must exist')

    const originalCwd = process.cwd()
    try {
      process.chdir(tempDir)
      execFileSync(process.execPath, [imageGuardScript, '--heic-to-avif', '--keep-heic'], { stdio: 'pipe' })
    } finally {
      process.chdir(originalCwd)
    }

    // Both files should exist
    assert.strictEqual(fs.existsSync(path.join(tempTestFolder, 'test.avif')), true, 'AVIF file should be created')
    assert.strictEqual(fs.existsSync(heicFile), true, 'HEIC file should be preserved with `--keep-heic`')

    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Reports savings without the HEIC files kept with `--keep-heic`, and notes them', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-keep-heic-savings-'))
    fs.copyFileSync(path.join(testFolder, 'test.heic'), path.join(tempDir, 'test.heic'))

    // The dry run goes first, as the real run leaves an AVIF file that later runs skip the HEIC file for
    const outputs = [['--dry'], []].map(args => execFileSync(process.execPath, [imageGuardScript, '--heic-to-avif', '--keep-heic', ...args, tempDir], { cwd: os.tmpdir(), encoding: 'utf8' }))
    const sizeDifference = fs.statSync(path.join(tempDir, 'test.heic')).size - fs.statSync(path.join(tempDir, 'test.avif')).size

    fs.rmSync(tempDir, { recursive: true, force: true })

    const [, savingsDry] = outputs[0].match(/would save (\d+\.\d{2})\sKB \(not counting 1 HEIC\/HEIF original kept as a backup\)\./) ?? []
    const [, savingsReal] = outputs[1].match(/You saved (\d+\.\d{2})\sKB \(not counting 1 HEIC\/HEIF original kept as a backup\)\./) ?? []
    assert.ok(sizeDifference > 0, 'The AVIF file should be smaller than the HEIC file')
    assert.strictEqual(savingsReal, (sizeDifference / 1024).toFixed(2), 'Savings should be the difference between the HEIC and the AVIF file')
    assert.strictEqual(savingsDry, savingsReal, 'Dry run should report the savings of a real run')
  })

  test('Ensures dry run does not convert HEIC files but reports sizes', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-heic-dry-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    // Remove pre-existing AVIF so the conversion path is exercised
    const avifFile = path.join(tempTestFolder, 'test.avif')
    if (fs.existsSync(avifFile)) {
      fs.unlinkSync(avifFile)
    }

    const heicFile = path.join(tempTestFolder, 'test.heic')
    const heicBefore = fs.statSync(heicFile)
    const filesBefore = fs.readdirSync(tempTestFolder).sort()

    const originalCwd = process.cwd()
    let output
    try {
      process.chdir(tempDir)
      output = execFileSync(process.execPath, [imageGuardScript, '--heic-to-avif', '--dry'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    } finally {
      process.chdir(originalCwd)
    }

    // HEIC should be unchanged
    const heicAfter = fs.statSync(heicFile)
    assert.strictEqual(heicAfter.size, heicBefore.size)
    assert.strictEqual(heicAfter.mtime.getTime(), heicBefore.mtime.getTime())

    // No files should be added or removed
    const filesAfter = fs.readdirSync(tempTestFolder).sort()
    assert.deepStrictEqual(filesAfter, filesBefore)

    // Dry run should report size data for HEIC conversion, and what it would save
    assert.match(output, /Converted.*test\.heic.*KB.*→.*KB/i, 'Dry run should report HEIC conversion sizes')
    assert.match(output, /Dry run completed\. Defensive base compression and conversion would save [1-9]\d*\.\d{2}\sKB\./)

    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Ensures HEIC files are ignored without `--heic-to-avif` flag', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-heic-noflag-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const heicFile = path.join(tempTestFolder, 'test.heic')
    const heicBefore = fs.statSync(heicFile)

    const originalCwd = process.cwd()
    try {
      process.chdir(tempDir)
      execFileSync(process.execPath, [imageGuardScript], { stdio: 'pipe' })
    } finally {
      process.chdir(originalCwd)
    }

    // HEIC should be untouched
    const heicAfter = fs.statSync(heicFile)
    assert.strictEqual(heicAfter.size, heicBefore.size)
    assert.strictEqual(heicAfter.mtime.getTime(), heicBefore.mtime.getTime())

    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Skips and reports corrupt files', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-corrupt-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const originalCwd = process.cwd()
    let output
    try {
      process.chdir(tempDir)
      output = execFileSync(process.execPath, [imageGuardScript], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    } finally {
      process.chdir(originalCwd)
      fs.rmSync(tempDir, { recursive: true, force: true })
    }

    assert.match(output, /Skipped.*test#corrupt\.gif.*corrupt file/i)
  })

  test('Ensures `--keep-heic` without `--heic-to-avif` issues warning', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-keep-warn-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const originalCwd = process.cwd()
    let output
    try {
      process.chdir(tempDir)
      // The warning goes to STDERR, so both streams are combined here
      const run = spawnSync(process.execPath, [imageGuardScript, '--keep-heic'], { encoding: 'utf8' })
      output = `${run.stdout}${run.stderr}`
    } finally {
      process.chdir(originalCwd)
    }

    assert.match(output, /`--keep-heic` has no effect without `--heic-to-avif`/)

    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('Compresses images in a directory given as an argument', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    // A .gitignore inside the selected directory must be honored, too
    const nestedDir = path.join(tempTestFolder, 'nested')
    fs.mkdirSync(nestedDir, { recursive: true })
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(nestedDir, 'test.png'))
    fs.copyFileSync(path.join(testFolder, 'test.jpg'), path.join(nestedDir, 'test.jpg'))
    fs.writeFileSync(path.join(nestedDir, '.gitignore'), 'test.png\n')
    const nestedIgnoredBefore = fs.statSync(path.join(nestedDir, 'test.png'))
    const nestedProcessedBefore = fs.statSync(path.join(nestedDir, 'test.jpg'))

    // Run from somewhere else entirely, so only the argument can select the files
    execFileSync(process.execPath, [imageGuardScript, tempTestFolder], { cwd: os.tmpdir(), stdio: 'pipe' })

    const { allCompressed, uncompressedFiles } = areImagesCompressed(tempTestFolder, testFolder)

    const nestedIgnoredAfter = fs.statSync(path.join(nestedDir, 'test.png'))
    const nestedProcessedAfter = fs.statSync(path.join(nestedDir, 'test.jpg'))

    fs.rmSync(tempDir, { recursive: true, force: true })

    if (uncompressedFiles.length > 0) {
      console.log('The following files were not compressed:', uncompressedFiles.join(', '))
    }
    assert.strictEqual(allCompressed, true)
    assert.strictEqual(nestedIgnoredAfter.size, nestedIgnoredBefore.size, 'Gitignored file should be untouched')
    assert.strictEqual(nestedIgnoredAfter.mtime.getTime(), nestedIgnoredBefore.mtime.getTime())
    assert.ok(nestedProcessedAfter.size < nestedProcessedBefore.size, 'Non-ignored file in the same directory should be compressed')
  })

  test('Honors .gitignore rules from parent directories up to the repository root', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-gitignore-parent-'))
    const subDir = path.join(tempDir, 'sub')
    const buildDir = path.join(subDir, 'build')
    fs.mkdirSync(buildDir, { recursive: true })

    await simpleGit(tempDir).init()
    fs.writeFileSync(path.join(tempDir, '.gitignore'), 'build/\n*.png\n!keep.png\n')

    const files = {
      ignoredByPattern: path.join(subDir, 'test.png'),
      ignoredByDirectory: path.join(buildDir, 'test.jpg'),
      unignored: path.join(subDir, 'keep.png'),
      processed: path.join(subDir, 'test.jpg')
    }
    fs.copyFileSync(path.join(testFolder, 'test.png'), files.ignoredByPattern)
    fs.copyFileSync(path.join(testFolder, 'test.jpg'), files.ignoredByDirectory)
    fs.copyFileSync(path.join(testFolder, 'test.png'), files.unignored)
    fs.copyFileSync(path.join(testFolder, 'test.jpg'), files.processed)
    const before = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, fs.statSync(file)]))

    execFileSync(process.execPath, [imageGuardScript, subDir], { cwd: os.tmpdir(), stdio: 'pipe' })

    const after = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, fs.statSync(file)]))

    fs.rmSync(tempDir, { recursive: true, force: true })

    for (const key of ['ignoredByPattern', 'ignoredByDirectory']) {
      assert.strictEqual(after[key].size, before[key].size, `${key} should be untouched`)
      assert.strictEqual(after[key].mtime.getTime(), before[key].mtime.getTime())
    }
    assert.ok(after.unignored.size < before.unignored.size, 'File re-included by a negation should be compressed')
    assert.ok(after.processed.size < before.processed.size, 'Non-ignored file should be compressed')
  })

  test('Resolves `--ignore` relative to the directory argument', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-ignore-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const [target, ...others] = fs.readdirSync(tempTestFolder).sort().filter(isIgnoreCandidate)
    const before = fs.statSync(path.join(tempTestFolder, target))
    const othersBefore = new Map(others.map(name => [name, fs.statSync(path.join(tempTestFolder, name))]))

    execFileSync(process.execPath, [imageGuardScript, `--ignore=${target}`, tempTestFolder], { cwd: os.tmpdir(), stdio: 'pipe' })

    const after = fs.statSync(path.join(tempTestFolder, target))

    // Verify the run was not a no-op: at least one non-ignored image must have been processed
    let shrunkCount = 0
    for (const [name, statBefore] of othersBefore) {
      if (fs.statSync(path.join(tempTestFolder, name)).size < statBefore.size) shrunkCount++
    }

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.strictEqual(after.size, before.size, `${target} should be untouched`)
    assert.strictEqual(after.mtime.getTime(), before.mtime.getTime())
    assert.ok(shrunkCount >= 1, 'Expected at least one non-ignored file to be compressed')
  })

  test('Fails on a path that does not exist, before processing any', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-missing-'))
    const file = path.join(tempDir, 'test.png')
    fs.copyFileSync(path.join(testFolder, 'test.png'), file)
    const before = fs.statSync(file)

    const run = spawnSync(process.execPath, [imageGuardScript, file, './no-such-path'], { cwd: tempDir, encoding: 'utf8' })
    const after = fs.statSync(file)

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.strictEqual(run.status, 1)
    assert.match(run.stderr, /No such file or directory: \.\/no-such-path/)
    assert.doesNotMatch(run.stderr, /Error running Image Guard:/)
    assert.strictEqual(after.size, before.size, 'Image should be untouched')
  })

  test('Compresses only the files given as arguments', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-file-'))
    copyFiles(testFolder, tempDir)
    const others = fs.readdirSync(tempDir).filter(name => isIgnoreCandidate(name) && name !== 'test.png')
    const othersBefore = new Map(others.map(name => [name, fs.statSync(path.join(tempDir, name))]))
    const before = fs.statSync(path.join(tempDir, 'test.png'))

    // Absolute, as lint-staged passes them
    const stdout = execFileSync(process.execPath, [imageGuardScript, path.join(tempDir, 'test.png')], { cwd: os.tmpdir(), encoding: 'utf8' })

    const after = fs.statSync(path.join(tempDir, 'test.png'))
    const othersUntouched = others.every(name => fs.statSync(path.join(tempDir, name)).mtime.getTime() === othersBefore.get(name).mtime.getTime())

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.ok(after.size < before.size, 'Given file should be compressed')
    assert.ok(othersUntouched, 'Images not given should be untouched')
    assert.match(stdout, /You saved/)
  })

  test('Compresses files and directories given together, each image once', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-several-'))
    const dirAssets = path.join(tempDir, 'assets')
    fs.mkdirSync(dirAssets)
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(dirAssets, 'test.png'))
    fs.copyFileSync(path.join(testFolder, 'test.jpg'), path.join(tempDir, 'test.jpg'))

    // The PNG file is named both on its own and through its directory
    const stdout = execFileSync(process.execPath, [imageGuardScript, 'assets', 'test.jpg', 'assets/test.png', './assets/'], { cwd: tempDir, encoding: 'utf8' })

    const compressedPng = fs.statSync(path.join(dirAssets, 'test.png')).size < fs.statSync(path.join(testFolder, 'test.png')).size
    const compressedJpg = fs.statSync(path.join(tempDir, 'test.jpg')).size < fs.statSync(path.join(testFolder, 'test.jpg')).size

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.ok(compressedPng, 'PNG file should be compressed')
    assert.ok(compressedJpg, 'JPG file should be compressed')
    assert.strictEqual(stdout.match(/Compressed .*test\.png/g)?.length, 1, 'PNG file should be processed once')
    assert.match(stdout, /Compressed test\.jpg/)
  })

  test('Skips files of other types given as arguments', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-other-'))
    fs.writeFileSync(path.join(tempDir, 'notes.txt'), 'Not an image')
    // Conversion and SVG compression are opt-in, also for files named explicitly
    fs.copyFileSync(path.join(testFolder, 'test.heic'), path.join(tempDir, 'test.heic'))
    fs.copyFileSync(path.join(testFolder, 'test.svg'), path.join(tempDir, 'test.svg'))
    const before = fs.readdirSync(tempDir).sort().map(name => fs.statSync(path.join(tempDir, name)).size)

    const run = spawnSync(process.execPath, [imageGuardScript, 'notes.txt', 'test.heic', 'test.svg'], { cwd: tempDir, encoding: 'utf8' })
    const after = fs.readdirSync(tempDir).sort().map(name => fs.statSync(path.join(tempDir, name)).size)

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.strictEqual(run.status, 0)
    assert.match(run.stdout, /There were no images to compress\./)
    assert.deepStrictEqual(after, before)
  })

  test('Applies `--ignore` to files relative to the current directory', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-file-ignore-'))
    const dirSub = path.join(tempDir, 'Sub')
    fs.mkdirSync(dirSub)
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(dirSub, 'ignored.png'))
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(dirSub, 'processed.png'))
    const before = fs.statSync(path.join(dirSub, 'ignored.png'))

    execFileSync(process.execPath, [imageGuardScript, '--ignore=sub/ignored.png', path.join(dirSub, 'ignored.png'), path.join(dirSub, 'processed.png')], { cwd: tempDir, stdio: 'pipe' })

    const afterIgnored = fs.statSync(path.join(dirSub, 'ignored.png'))
    const afterProcessed = fs.statSync(path.join(dirSub, 'processed.png'))

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.strictEqual(afterIgnored.size, before.size, 'Ignored file should be untouched')
    assert.strictEqual(afterIgnored.mtime.getTime(), before.mtime.getTime())
    assert.ok(afterProcessed.size < before.size, 'Other file should be compressed')
  })

  test('Applies `--ignore` to files given through a symlinked directory by the name given', { skip: process.platform === 'win32' }, () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-alias-ignore-'))
    const dirProject = path.join(tempDir, 'project')
    const dirReal = path.join(tempDir, 'real')
    fs.mkdirSync(dirProject)
    fs.mkdirSync(dirReal)
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(dirReal, 'test.png'))
    fs.symlinkSync(dirReal, path.join(dirProject, 'alias'))
    const before = fs.statSync(path.join(dirReal, 'test.png'))

    execFileSync(process.execPath, [imageGuardScript, '--ignore=alias', 'alias/test.png'], { cwd: dirProject, stdio: 'pipe' })
    const after = fs.statSync(path.join(dirReal, 'test.png'))

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.strictEqual(after.size, before.size, 'Ignored file should be untouched')
    assert.strictEqual(after.mtime.getTime(), before.mtime.getTime())
  })

  test('Processes an image named through a symlinked directory and its real path once', { skip: process.platform === 'win32' }, () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-alias-once-'))
    fs.mkdirSync(path.join(tempDir, 'real'))
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(tempDir, 'real', 'test.png'))
    fs.symlinkSync(path.join(tempDir, 'real'), path.join(tempDir, 'alias'))

    const stdout = execFileSync(process.execPath, [imageGuardScript, 'alias/test.png', 'real/test.png', 'alias'], { cwd: tempDir, encoding: 'utf8' })

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.strictEqual(stdout.match(/Compressed .*test\.png/g)?.length, 1, 'Image should be processed once')
    assert.match(stdout, /Compressed alias\/test\.png/, 'Image should keep the name it was first given')
  })

  test('Leaves symlinked images alone, named or found, so as not to replace the links', { skip: process.platform === 'win32' }, () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-file-symlink-'))
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(tempDir, 'real.png'))
    fs.symlinkSync('real.png', path.join(tempDir, 'alias.png'))

    const stdout = execFileSync(process.execPath, [imageGuardScript, 'alias.png', 'real.png', '.'], { cwd: tempDir, encoding: 'utf8' })
    const isLink = fs.lstatSync(path.join(tempDir, 'alias.png')).isSymbolicLink()

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.ok(isLink, 'Symlink should stay a symlink')
    assert.strictEqual(stdout.match(/Compressed .*\.png/g)?.length, 1, 'Image should be processed once')
    assert.match(stdout, /Compressed real\.png/, 'Image should be processed by its real name')
  })

  test('Compresses gitignored files given as arguments, as Git leaves tracked files to the user', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-path-file-gitignore-'))
    fs.writeFileSync(path.join(tempDir, '.gitignore'), '*.png\n')
    fs.copyFileSync(path.join(testFolder, 'test.png'), path.join(tempDir, 'test.png'))
    const before = fs.statSync(path.join(tempDir, 'test.png'))

    execFileSync(process.execPath, [imageGuardScript, 'test.png'], { cwd: tempDir, stdio: 'pipe' })
    const after = fs.statSync(path.join(tempDir, 'test.png'))

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.ok(after.size < before.size, 'File given explicitly should be compressed')
  })

  test('Rejects paths combined with `--staged`', () => {
    assert.throws(
      () => execFileSync(process.execPath, [imageGuardScript, '--staged', '.'], { cwd: os.tmpdir(), stdio: 'pipe' }),
      /takes its files from Git/
    )
  })

  test('Shows help with `--help`', () => {
    const output = execFileSync(process.execPath, [imageGuardScript, '--help'], { cwd: os.tmpdir(), encoding: 'utf8' })
    assert.match(output, /Usage: image-guard \[options\] \[path\.\.\.\]/)
    assert.match(output, /--heic-to-avif/)
    assert.match(output, /--svg/)
    assert.match(output, /--staged/)
  })

  test('Shows help with `-h`', () => {
    const output = execFileSync(process.execPath, [imageGuardScript, '-h'], { cwd: os.tmpdir(), encoding: 'utf8' })
    assert.match(output, /Usage: image-guard/)
  })

  test('Points at `--help` for an unknown option', () => {
    const run = spawnSync(process.execPath, [imageGuardScript, '--bogus'], { cwd: os.tmpdir(), encoding: 'utf8' })
    assert.strictEqual(run.status, 1)
    assert.match(run.stderr, /Unknown option .+image-guard --help/)

    // A setup failure is the user’s to fix, so it prints without the bug-report prefix
    assert.doesNotMatch(run.stderr, /Error running Image Guard:/)
  })

  test('Lists every short form in the help output', () => {
    const output = execFileSync(process.execPath, [imageGuardScript, '--help'], { cwd: os.tmpdir(), encoding: 'utf8' })
    for (const [short, long] of [['-i', '--ignore'], ['-q', '--quiet'], ['-d', '--dry'], ['-h', '--help'], ['-V', '--version']]) {
      assert.match(output, new RegExp(`${short}, ${long}\\b`), `Help should pair ${short} with ${long}`)
    }
  })

  test('Shows the version with `--version` and `-V`', () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'))
    for (const flag of ['--version', '-V']) {
      const output = execFileSync(process.execPath, [imageGuardScript, flag], { cwd: os.tmpdir(), encoding: 'utf8' })
      assert.strictEqual(output.trim(), version)
    }
  })

  test('Treats `-d` and `-q` like their long forms, including as a group', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-short-flags-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const before = fs.readdirSync(tempTestFolder).sort().map(file => ({ file, stats: fs.statSync(path.join(tempTestFolder, file)) }))

    const output = execFileSync(process.execPath, [imageGuardScript, '-dq', tempTestFolder], { cwd: os.tmpdir(), encoding: 'utf8' })

    const after = fs.readdirSync(tempTestFolder).sort().map(file => ({ file, stats: fs.statSync(path.join(tempTestFolder, file)) }))

    fs.rmSync(tempDir, { recursive: true, force: true })

    // `-q`: Summary only, no per-file lines
    assert.match(output, /Dry run completed\. Defensive base compression would save/)
    assert.doesNotMatch(output, /Compressed|Skipped/)

    // `-d`: No file touched
    before.forEach((b, i) => {
      assert.strictEqual(after[i].file, b.file)
      assert.strictEqual(after[i].stats.size, b.stats.size)
      assert.strictEqual(after[i].stats.mtime.getTime(), b.stats.mtime.getTime())
    })
  })

  test('Accepts `-i` as the short form of `--ignore`', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-short-ignore-'))
    const tempTestFolder = path.join(tempDir, 'test')
    copyFiles(testFolder, tempTestFolder)

    const [target, ...others] = fs.readdirSync(tempTestFolder).sort().filter(isIgnoreCandidate)
    const before = fs.statSync(path.join(tempTestFolder, target))
    const othersBefore = new Map(others.map(name => [name, fs.statSync(path.join(tempTestFolder, name))]))

    execFileSync(process.execPath, [imageGuardScript, '-i', target, tempTestFolder], { cwd: os.tmpdir(), stdio: 'pipe' })

    const after = fs.statSync(path.join(tempTestFolder, target))

    let shrunkCount = 0
    for (const [name, statBefore] of othersBefore) {
      if (fs.statSync(path.join(tempTestFolder, name)).size < statBefore.size) shrunkCount++
    }

    fs.rmSync(tempDir, { recursive: true, force: true })

    assert.strictEqual(after.size, before.size, `${target} should be untouched`)
    assert.strictEqual(after.mtime.getTime(), before.mtime.getTime())
    assert.ok(shrunkCount >= 1, 'Expected at least one non-ignored file to be compressed')
  })

  test('Runs through a symlink, as in global installs', { skip: process.platform === 'win32' }, () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-guard-global-'))
    try {
      const dirModules = path.join(tempDir, 'lib', 'node_modules')
      fs.mkdirSync(dirModules, { recursive: true })
      fs.mkdirSync(path.join(tempDir, 'bin'))
      fs.symlinkSync(path.join(__dirname, '..'), path.join(dirModules, 'image-guard'))
      fs.symlinkSync('../lib/node_modules/image-guard/bin/image-guard.sh', path.join(tempDir, 'bin', 'image-guard'))
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'))

      assert.strictEqual(execFileSync(path.join(tempDir, 'bin', 'image-guard'), ['--version'], { encoding: 'utf8' }).trim(), pkg.version)
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })
})