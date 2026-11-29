// This file, which had been forked from imagemin-merlin, was modified for image-guard: https://github.com/sumcumo/imagemin-merlin/compare/master...j9t:master

import { glob } from 'tinyglobby'
import { simpleGit } from 'simple-git'
import { parseArgs, styleText } from 'node:util'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import picomatch from 'picomatch'
import sharp from 'sharp'
import { createCache } from './cache.js'
import { createGitignoreFilter } from './gitignore.js'
import { styleStderr, utils } from './utils.js'

// Files to be compressed
export const fileTypes = ['avif', 'gif', 'jpg', 'jpeg', 'png', 'webp'];

// Files to be converted (require explicit opt-in)
export const convertTypes = ['heic', 'heif'];

// Files to be compressed with explicit opt-in
export const svgTypes = ['svg'];

const getExt = (file) => path.extname(file).slice(1).toLowerCase()

// Marks a failure as the user’s to fix rather than a bug
function setupError(message) {
  const err = new Error(message)
  err.setupFailed = true
  return err
}

export async function runImageGuard() {
  const options = {
    'heic-to-avif': { type: 'boolean', default: false },
    'keep-heic': { type: 'boolean', default: false },
    svg: { type: 'boolean', default: false },
    ignore: { type: 'string', short: 'i', multiple: false, default: '' },
    quiet: { type: 'boolean', short: 'q', default: false },
    dry: { type: 'boolean', short: 'd', default: false },
    staged: { type: 'boolean', default: false },
    'no-cache': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'V', default: false }
  }

  let argv, positionals
  try {
    ({ values: argv, positionals } = parseArgs({ options, allowPositionals: true }))
  } catch (err) {
    // `parseArgs` appends guidance about `--` that only muddies a plain typo
    const [summary] = err.message.split('. ')
    throw setupError(`${summary}—run \`image-guard --help\` for the available options.`)
  }

  if (argv.help) {
    console.log(`Usage: image-guard [options] [path...]

Compress images in place, and optionally convert HEIC/HEIF files to AVIF.

Arguments:
  path  Files and directories to process (default: current directory)

Options:
      --heic-to-avif    Also convert HEIC/HEIF files to AVIF
      --keep-heic       Keep the original HEIC/HEIF files as backups (only with \`--heic-to-avif\`)
      --svg             Also compress SVG files
  -i, --ignore <paths>  Comma-separated paths or glob patterns to exclude
  -q, --quiet           Print only the final summary
  -d, --dry             Show what would change without writing any files
      --staged          Process only images staged in Git (not combinable with paths)
      --no-cache        Process images even if recorded as already processed
  -h, --help            Show this help
  -V, --version         Show the version number`)
    return
  }

  if (argv.version) {
    const pkg = JSON.parse(fsSync.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    console.log(pkg.version)
    return
  }

  if (positionals.length && argv.staged) {
    throw setupError('`--staged` takes its files from Git, not from paths—pass one or the other.')
  }

  const paths = positionals.length ? positionals : ['.']
  const dirs = []
  const filesNamed = []
  for (const p of paths) {
    let stats
    try {
      stats = fsSync.statSync(p)
    } catch {
      throw setupError(`No such file or directory: ${p}`)
    }
    if (stats.isDirectory()) dirs.push(p)
    else filesNamed.push(p)
  }

  // Remembers images that can’t be compressed further, so later runs can skip them;
  // with paths from several projects, the first one’s record serves all, as entries
  // hold for any project
  const dirCacheStart = argv.staged ? '.' : dirs[0] ?? path.dirname(filesNamed[0])
  const cache = argv['no-cache'] ? undefined : createCache(dirCacheStart, utils.fingerprint)

  const noteCached = () => {
    const hits = cache?.hits ?? 0
    if (hits === 0) return ''
    return hits === 1 ? ' 1 image was skipped as already processed.' : ` ${hits} images were skipped as already processed.`
  }

  // Share status; dry runs tell what a real run would save
  const summary = (run, includesConversion = false, partial = false) => {
    if (!run) {
      const what = includesConversion ? 'images to compress or convert' : 'images to compress'
      console.info(styleText(['bold'], `There were no ${what}.`))
      return
    }
    const action = includesConversion ? 'compression and conversion' : 'compression'
    const outcome = partial ? 'partially completed (some tasks failed)' : 'completed'
    const size = utils.sizeReadable(savedBytes)
    const status = argv.dry ? `Dry run ${outcome}.` : `Defensive base ${action} ${outcome}.`
    const originals = keptOriginals === 1 ? '1 HEIC/HEIF original' : `${keptOriginals} HEIC/HEIF originals`
    const backups = keptOriginals === 1 ? 'a backup' : 'backups'
    const noteKept = keptOriginals === 0 ? '' : ` (not counting ${originals} kept as ${backups})`
    let savings = argv.dry ? ` Defensive base ${action} would save ${size}${noteKept}.` : ` You saved ${size}${noteKept}.`
    // Partial runs only mention savings if there are any,
    // but always note HEIC/HEIF backups
    if (partial && savedBytes === 0) savings = keptOriginals === 0 ? '' : ` Kept ${originals} as ${backups}.`
    console.info(styleText(['bold'], `\n${status}${savings}${noteCached()}`))
  }

  if (argv['keep-heic'] && !argv['heic-to-avif']) {
    console.warn(styleStderr('yellow', '`--keep-heic` has no effect without `--heic-to-avif`'))
  }

  const doConversion = argv['heic-to-avif']
  const compressTypes = argv.svg ? [...fileTypes, ...svgTypes] : fileTypes
  const allTypes = doConversion ? [...compressTypes, ...convertTypes] : compressTypes
  if (!argv.quiet) {
    let where = ''
    if (paths.length > 1) where = `, in ${paths.length} paths`
    else if (paths[0] !== '.') where = `, in ${paths[0]}`
    console.log(`(Search pattern: ${allTypes.join(', ')}${where})\n`)
  }

  let savedBytes = 0
  let keptOriginals = 0

  // Tiny in-house concurrency limiter
  const createLimiter = (concurrency) => {
    concurrency = Math.max(1, Number(concurrency) || 1)
    let active = 0
    const queue = []
    let head = 0 // Index-based queue head to avoid O(n) shift

    const maybeCompact = () => {
      // Compact when a lot of items have been consumed to avoid unbounded growth
      // Heuristic: When head is large and at least half was consumed
      if (head > 1024 && head >= (queue.length - head)) {
        queue.splice(0, head)
        head = 0
      }
    }

    const next = () => {
      if (active >= concurrency) return
      if (head >= queue.length) return
      active++
      const { fn, resolve, reject } = queue[head++]
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          active--
          maybeCompact()
          next()
        })
    }
    return fn => new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject })
      next()
    })
  }

  // Capped to bound memory, as each file in flight holds its decoded pixels
  const desiredFileConcurrency = Math.min(os.availableParallelism(), 8)
  const perTaskThreads = Math.max(1, Math.floor(os.availableParallelism() / desiredFileConcurrency))

  // sharp runs on libuv’s thread pool (4 threads by default), which caps files
  // in flight regardless of the limiter; this must happen before the first
  // asynchronous I/O and respects a user setting
  process.env.UV_THREADPOOL_SIZE ??= String(desiredFileConcurrency)
  try {
    sharp.concurrency(perTaskThreads)
  } catch {
    // Best-effort; ignore if not supported
  }
  const limit = createLimiter(desiredFileConcurrency)

  // Paths written or removed, by the image they came from
  const changesBySource = new Map()

  const processResults = (results, files) => {
    let hadFailures = false
    let addedBytes = 0
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        addedBytes += r.value.saved
        if (r.value.changed.length) changesBySource.set(files[i], r.value.changed)
      } else {
        hadFailures = true
        if (r.reason?.cause) {
          console.error(styleStderr('red', `${r.reason.message}:`), r.reason.cause)
        } else {
          console.error(styleStderr('red', 'Task failed:'), r.reason?.message ?? String(r.reason))
        }
      }
    })
    return { hadFailures, addedBytes }
  }

  const compress = async (files, dry) => {
    if (files.length === 0) return false

    const tasks = files.map(file => limit(() => utils.compression(file, dry, argv.quiet, cache)))
    const results = await Promise.allSettled(tasks)

    const { hadFailures, addedBytes } = processResults(results, files)
    savedBytes += addedBytes
    return hadFailures
  }

  const convert = async (files, dry, keepOriginal) => {
    if (files.length === 0) return false

    const tasks = files.map(file => limit(() => utils.conversion(file, dry, keepOriginal, argv.quiet)))
    const results = await Promise.allSettled(tasks)

    const { hadFailures, addedBytes } = processResults(results, files)
    savedBytes += addedBytes
    keptOriginals += results.filter(r => r.status === 'fulfilled' && r.value.kept).length
    return hadFailures
  }

  // Plain patterns also get a “/**” variant so directories are excluded with
  // their contents: “dir/” resolves only where tinyglobby can stat it, and a bare
  // “dir” only covers what the walk descends into
  const ignorePatterns = (argv.ignore || '')
    .split(',')
    .map(s => s.trim().replace(/^!/, '').replace(/\/+$/, ''))
    .filter(Boolean)
    .flatMap(p => (/[*?[\]{}]/.test(p) ? [p] : [p, `${p}/**`]))

  // Globbing runs with `dir` as its base—so ignore patterns and .gitignore
  // lookup are relative to the searched directory, not to the shell’s—and the
  // results are rejoined for display and file access
  const findFiles = async (dir) => {
    // Rely on `caseSensitiveMatch: false` instead of duplicating upper/lower-case
    const patterns = [...allTypes.map(type => `**/*.${type}`), ...ignorePatterns.map(p => `!${p}`)]
    const files = await glob(patterns, {
      cwd: dir,
      onlyFiles: true,
      caseSensitiveMatch: false
    })
    const isGitignored = createGitignoreFilter(dir)
    return files.map(file => path.join(dir, file)).filter(file => !fsSync.lstatSync(file).isSymbolicLink() && !isGitignored(path.resolve(file)))
  }

  // Files named on the command line or staged in Git, with ignore patterns relative to the
  // current directory; .gitignore doesn’t apply, as it doesn’t to tracked files in Git
  const isIgnored = picomatch(ignorePatterns, { dot: true, nocase: true })
  // By the names given, as patterns may name symlinked directories, except for the current
  // directory, which paths may reach through a symlink (as /tmp on macOS)
  const toRelative = (file, dirCurrent) => {
    const fileResolved = path.resolve(file)
    for (let dir = path.dirname(fileResolved); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (dir === dirCurrent || fsSync.realpathSync(dir) === dirCurrent) return path.relative(dir, fileResolved)
    }
    return path.relative(dirCurrent, fileResolved)
  }
  const filterNamedFiles = (files) => {
    const dirCurrent = fsSync.realpathSync('.')
    return files.filter(file => {
      if (!allTypes.includes(getExt(file))) return false
      // Staged files may have been deleted since, and symlinks would be replaced by their compressed targets
      if (!fsSync.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false
      return !ignorePatterns.length || !isIgnored(toRelative(file, dirCurrent).split(path.sep).join('/'))
    })
  }

  let hadFailures
  let totalFiles = 0

  // Runs compression and conversion in parallel (on non-overlapping file sets)
  const processFiles = async (files) => {
    const compressionFiles = files.filter(file => compressTypes.includes(getExt(file)))
    const conversionFiles = doConversion ? files.filter(file => convertTypes.includes(getExt(file))) : []
    totalFiles += compressionFiles.length + conversionFiles.length
    const [compFailed, convFailed] = await Promise.all([
      compress(compressionFiles, argv.dry),
      convert(conversionFiles, argv.dry, argv['keep-heic'])
    ])
    return compFailed || convFailed
  }

  if (argv.staged) {
    try {
      // Git reports paths relative to the repository root
      process.chdir((await simpleGit().revparse(['--show-toplevel'])).trim())
      const git = simpleGit()
      // `-z` keeps Git from quoting names with non-ASCII characters
      const listFiles = async (args) => (await git.raw(['diff', '--name-only', '-z', ...args])).split('\0').filter(Boolean)
      const stagedFiles = await listFiles(['--cached', '--diff-filter=ACMRT'])
      const unstagedFiles = new Set(await listFiles([]))

      hadFailures = await processFiles(filterNamedFiles(stagedFiles))

      // Stages the results so the commit includes them, except where that would
      // also stage changes the user left unstaged
      const pathsToStage = []
      for (const [file, changed] of changesBySource) {
        if (unstagedFiles.has(file)) {
          console.warn(styleStderr('yellow', `Didn’t stage ${changed.join(', ')}, as ${file} has unstaged changes`))
        } else {
          pathsToStage.push(...changed)
        }
      }
      // Batched to stay within command-line length limits
      for (let i = 0; i < pathsToStage.length; i += 100) {
        await git.raw(['add', '--all', '--', ...pathsToStage.slice(i, i + 100).map(p => `:(literal)${p}`)])
      }
    } catch (err) {
      console.error(err)
      hadFailures = true
    }
  } else {
    const files = [...filterNamedFiles(filesNamed), ...(await Promise.all(dirs.map(findFiles))).flat()]
    // Processes each image once, however often and through whichever symlinked directories it was named
    const filesUnique = [...new Map(files.map(file => [fsSync.realpathSync(file), file])).values()]
    hadFailures = await processFiles(filesUnique)
  }

  if (!argv.dry) cache?.save()

  if (hadFailures) process.exitCode = 1

  // A run that failed before finding files has nothing to sum up
  if (!hadFailures || totalFiles > 0) summary(totalFiles > 0, doConversion, hadFailures)
}