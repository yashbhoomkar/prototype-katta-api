'use strict'
// Why this file exists: the one place that says which C++ compiler we use, where it lies, and how it is put there, so a
// developer's machine, CI and the server compile with exactly the same bytes.
//
// It is the clang and wasm-ld of one Emscripten build, called directly. Why without Emscripten's own scripts: they need
// Python and Node for each compile and 1.4 GB on disk; the three programs with their headers and libraries need 320 MB.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { execFileSync } = require('node:child_process')

// Emscripten 7.0.5, by the commit of its release build. Why a checksum too: an address can start to serve something else.
// The last number counts our own changes to what is taken out of it (WANTED), so that an older install is not used.
const VERSION = '7.0.5-0c579737-2'
const URL_OF_ARCHIVE = 'https://storage.googleapis.com/webassembly/emscripten-releases-builds/linux/0c579737e35d4ae5609d3984dbda51ac113f7dff/wasm-binaries.tar.xz'
const SHA256 = '7f9040402eddaa48a673ba1d4268a83b3271222fe6534d7d579f8607e715ebd0'

// Why these libraries: what the link line below names, in the variants for C++ exceptions and one thread
const LIBRARIES = Object.freeze(['c', 'dlmalloc', 'clang_rt.builtins', 'c++-legacyexcept', 'c++abi-legacyexcept', 'unwind-legacyexcept',
  'standalonewasm-memgrow', 'stubs', 'noexit'])
const START_FILE = 'crt1_reactor.o'
const SYSROOT = 'install/emscripten/cache/sysroot'
const LIB = 'lib/wasm32-emscripten'
// What is taken out of the archive (names as tar lists them), everything else stays inside
const WANTED = Object.freeze(['install/bin/clang-24', 'install/bin/lld', 'install/bin/llvm-symbolizer', 'install/lib/clang/24/include', `${SYSROOT}/include`,
  `${SYSROOT}/${LIB}/${START_FILE}`, ...LIBRARIES.map((name) => `${SYSROOT}/${LIB}/lib${name}.a`)])

// Why outside the folders git and the deploy copy: 310 MB of binaries belong to a machine, not to a release
const toolchainDir = (env = process.env) => path.join(env.KATTA_CPP_ROOT || path.join(__dirname, '..', '..', '..', '.cpp-toolchain'), VERSION)

// The paths the compile step uses
function toolchain(dir = toolchainDir()) {
  const sysroot = path.join(dir, 'sysroot')
  return {
    dir,
    clang: path.join(dir, 'bin', 'clang++'),
    linker: path.join(dir, 'bin', 'wasm-ld'),
    // Turns a place in a program into a file and line (lines.js)
    symbolizer: path.join(dir, 'bin', 'llvm-symbolizer'),
    sysroot,
    resources: path.join(dir, 'lib', 'clang', '24'),
    libraries: path.join(sysroot, LIB),
    startFile: path.join(sysroot, LIB, START_FILE),
    libraryNames: LIBRARIES,
  }
}

// Why by the last file written: an install that was cut off must not pass for a whole one
const isInstalled = (dir = toolchainDir()) => fs.existsSync(path.join(dir, 'installed'))

async function sha256Of(file) {
  const hash = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(file), hash)
  return hash.digest('hex')
}

// Downloads (or takes `archive`, a file already here), checks and unpacks the compiler into `dir`.
async function install({ dir = toolchainDir(), archive = null, log = () => {} } = {}) {
  if (isInstalled(dir)) return dir
  const work = `${dir}.part`
  fs.rmSync(work, { recursive: true, force: true })
  fs.mkdirSync(work, { recursive: true })
  try {
    let file = archive
    if (!file) {
      file = path.join(work, 'archive.tar.xz')
      log(`downloading ${URL_OF_ARCHIVE}`)
      const answer = await fetch(URL_OF_ARCHIVE)
      if (!answer.ok) throw new Error(`the compiler could not be downloaded: HTTP ${answer.status}`)
      await pipeline(Readable.fromWeb(answer.body), fs.createWriteStream(file))
    }
    const found = await sha256Of(file)
    if (found !== SHA256) throw new Error(`the compiler's checksum is ${found}, not ${SHA256}; nothing was installed`)
    log('unpacking')
    execFileSync('tar', ['-xJf', file, '-C', work, ...WANTED])
    // Why moved: the archive's own layout has the headers five folders deep
    fs.renameSync(path.join(work, SYSROOT), path.join(work, 'sysroot'))
    fs.mkdirSync(path.join(work, 'bin'))
    fs.renameSync(path.join(work, 'install/bin/clang-24'), path.join(work, 'bin', 'clang++'))
    fs.renameSync(path.join(work, 'install/bin/lld'), path.join(work, 'bin', 'wasm-ld'))
    fs.renameSync(path.join(work, 'install/bin/llvm-symbolizer'), path.join(work, 'bin', 'llvm-symbolizer'))
    fs.renameSync(path.join(work, 'install/lib'), path.join(work, 'lib'))
    fs.rmSync(path.join(work, 'install'), { recursive: true })
    if (!archive) fs.rmSync(file)
    fs.writeFileSync(path.join(work, 'installed'), `${VERSION}\n`)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.renameSync(work, dir)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
  return dir
}

module.exports = { VERSION, SHA256, toolchain, toolchainDir, isInstalled, install }
