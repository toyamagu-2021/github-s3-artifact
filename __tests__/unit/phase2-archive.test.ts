import {describe, expect, it} from 'vitest'
import {createHash} from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {Readable} from 'node:stream'
import yauzl from 'yauzl'
import {findFilesToUpload, buildZipSpecificationAsync} from '../../src/core/search.js'
import {createZipArchiveStream} from '../../src/core/archive-zip.js'
import {
  extractArchiveStream,
  extractUnixExecuteBits,
  verifyDigestAndMaterialize
} from '../../src/core/extract-zip.js'
import {ArtifactValidationError, ZipSlipError} from '../../src/shared/errors.js'
import {parseSha256Digest} from '../../src/shared/types.js'

async function collectStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

async function readZipEntries(zipBuffer: Buffer): Promise<yauzl.Entry[]> {
  const zipFile = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.fromBuffer(zipBuffer, {lazyEntries: true}, (err, file) => {
      if (err || !file) {
        reject(err ?? new Error('Failed to open zip buffer'))
        return
      }
      resolve(file)
    })
  })
  try {
    return await new Promise<yauzl.Entry[]>((resolve, reject) => {
      const entries: yauzl.Entry[] = []
      zipFile.on('error', reject)
      zipFile.on('end', () => resolve(entries))
      zipFile.on('entry', (entry: yauzl.Entry) => {
        entries.push(entry)
        zipFile.readEntry()
      })
      zipFile.readEntry()
    })
  } finally {
    zipFile.close()
  }
}

interface RawZipOptions {
  readonly versionMadeBy?: number
  readonly externalFileAttributes?: number
}

function createRawZipBuffer(
  entryName: string,
  content: string,
  options: RawZipOptions = {}
): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8')
  const dataBuf = Buffer.from(content, 'utf8')
  const versionMadeBy = options.versionMadeBy ?? 20
  const externalFileAttributes = (options.externalFileAttributes ?? 0) >>> 0

  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt16LE(0, 6)
  localHeader.writeUInt16LE(0, 8)
  localHeader.writeUInt16LE(0, 10)
  localHeader.writeUInt16LE(0, 12)
  const crc = crc32(dataBuf)
  localHeader.writeUInt32LE(crc >>> 0, 14)
  localHeader.writeUInt32LE(dataBuf.length, 18)
  localHeader.writeUInt32LE(dataBuf.length, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  localHeader.writeUInt16LE(0, 28)

  const cdOffset = localHeader.length + nameBuf.length + dataBuf.length
  const centralHeader = Buffer.alloc(46)
  centralHeader.writeUInt32LE(0x02014b50, 0)
  centralHeader.writeUInt16LE(versionMadeBy, 4)
  centralHeader.writeUInt16LE(20, 6)
  centralHeader.writeUInt16LE(0, 8)
  centralHeader.writeUInt16LE(0, 10)
  centralHeader.writeUInt16LE(0, 12)
  centralHeader.writeUInt16LE(0, 14)
  centralHeader.writeUInt32LE(crc >>> 0, 16)
  centralHeader.writeUInt32LE(dataBuf.length, 20)
  centralHeader.writeUInt32LE(dataBuf.length, 24)
  centralHeader.writeUInt16LE(nameBuf.length, 28)
  centralHeader.writeUInt16LE(0, 30)
  centralHeader.writeUInt16LE(0, 32)
  centralHeader.writeUInt16LE(0, 34)
  centralHeader.writeUInt16LE(0, 36)
  centralHeader.writeUInt32LE(externalFileAttributes, 38)
  centralHeader.writeUInt32LE(0, 42)

  const cdSize = centralHeader.length + nameBuf.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([localHeader, nameBuf, dataBuf, centralHeader, nameBuf, eocd])
}

function createMaliciousZipBuffer(entryName: string, content: string): Buffer {
  return createRawZipBuffer(entryName, content)
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (const byte of buf) {
    c ^= byte
    for (let i = 0; i < 8; i++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

describe('Phase 2: search, zip creation, extraction, Zip-Slip, and digest verification', () => {
  it('computes single-file root stripping, multi-path LCA, excludes, hidden files, and symlinks (AC-01, AC-02, AC-03)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-search-'))
    try {
      await fs.mkdir(path.join(tmp, 'a/b'), {recursive: true})
      await fs.writeFile(path.join(tmp, 'a/b/hello.txt'), 'hello')

      await fs.mkdir(path.join(tmp, 'pkg-a/dist'), {recursive: true})
      await fs.mkdir(path.join(tmp, 'pkg-b/dist'), {recursive: true})
      await fs.writeFile(path.join(tmp, 'pkg-a/dist/main.js'), 'a')
      await fs.writeFile(path.join(tmp, 'pkg-a/dist/sourcemap.map'), 'map')
      await fs.writeFile(path.join(tmp, 'pkg-b/dist/sub.js'), 'b')

      await fs.writeFile(path.join(tmp, '.env'), 'SECRET=1')
      await fs.mkdir(path.join(tmp, '.hidden'), {recursive: true})
      await fs.writeFile(path.join(tmp, '.hidden/file.txt'), 'hidden')
      await fs.writeFile(path.join(tmp, 'real.txt'), 'real-content')
      await fs.symlink(path.join(tmp, 'real.txt'), path.join(tmp, 'pkg-a/dist/link.txt'))
      await fs.symlink(path.join(tmp, 'missing-target.txt'), path.join(tmp, 'pkg-a/dist/broken.txt'))

      const single = await findFilesToUpload(path.join(tmp, 'a/b/hello.txt'), false)
      expect(single.filesToUpload).toEqual([path.join(tmp, 'a/b/hello.txt')])
      expect(single.rootDirectory).toBe(path.join(tmp, 'a/b'))
      const singleSpec = await buildZipSpecificationAsync(single.filesToUpload, single.rootDirectory)
      expect(singleSpec.map(s => s.archivePath)).toEqual(['hello.txt'])

      const multiPattern = [
        path.join(tmp, 'pkg-a/dist/**'),
        path.join(tmp, 'pkg-b/dist/**'),
        `!${path.join(tmp, '**/sourcemap.map')}`
      ].join('\n')
      const multi = await findFilesToUpload(multiPattern, false)
      expect(multi.rootDirectory).toBe(tmp)
      const multiSpec = await buildZipSpecificationAsync(multi.filesToUpload, multi.rootDirectory)
      const relPaths = multiSpec.map(s => s.archivePath).sort()
      expect(relPaths).toEqual([
        'pkg-a/dist/link.txt',
        'pkg-a/dist/main.js',
        'pkg-b/dist/sub.js'
      ])
      expect(multiSpec.find(s => s.archivePath === 'pkg-a/dist/link.txt')?.isSymbolicLink).toBe(true)

      const noHidden = await findFilesToUpload(path.join(tmp, '**/*'), false)
      expect(noHidden.filesToUpload.some(f => f.includes('.env'))).toBe(false)
      expect(noHidden.filesToUpload.some(f => f.includes('.hidden'))).toBe(false)

      const withHidden = await findFilesToUpload(path.join(tmp, '**/*'), true)
      expect(withHidden.filesToUpload.some(f => f.endsWith('.env'))).toBe(true)
      expect(
        withHidden.filesToUpload.some(f => f.endsWith(path.join('.hidden', 'file.txt')))
      ).toBe(true)

      const zipStream = await createZipArchiveStream(multiSpec, 6)
      const zipBuffer = await collectStream(zipStream)
      const digest = parseSha256Digest(
        `sha256:${createHash('sha256').update(zipBuffer).digest('hex')}`
      )

      const outDir = path.join(tmp, 'extracted')
      const res = await verifyDigestAndMaterialize({
        stream: Readable.from(zipBuffer),
        expectedDigest: digest,
        destinationDir: outDir,
        archived: true,
        rawFileName: 'multi.zip',
        skipDecompress: false
      })
      expect(res.digestMismatch).toBe(false)
      expect(await fs.readFile(path.join(outDir, 'pkg-a/dist/link.txt'), 'utf8')).toBe('real-content')
      expect(await fs.readFile(path.join(outDir, 'pkg-b/dist/sub.js'), 'utf8')).toBe('b')
      const linkStat = await fs.lstat(path.join(outDir, 'pkg-a/dist/link.txt'))
      expect(linkStat.isSymbolicLink()).toBe(false)
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('rejects NTFS invalid characters inside archive relative paths (AC-16)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-ntfs-'))
    try {
      const badFile = path.join(tmp, 'bad:name.txt')
      await fs.writeFile(badFile, 'x')
      await expect(buildZipSpecificationAsync([badFile], tmp)).rejects.toBeInstanceOf(
        ArtifactValidationError
      )
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('prevents writing files before failing on digest mismatch when failOnDigestMismatch is true (AC-14)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-digest-'))
    try {
      const zipBuf = createMaliciousZipBuffer('safe.txt', 'payload')
      const outDir = path.join(tmp, 'out')
      await fs.mkdir(outDir, {recursive: true})

      const result = await verifyDigestAndMaterialize({
        stream: Readable.from(zipBuf),
        expectedDigest: parseSha256Digest(`sha256:${'0'.repeat(64)}`),
        destinationDir: outDir,
        archived: true,
        rawFileName: 'test.zip',
        skipDecompress: false,
        abortOnDigestMismatch: true
      })

      expect(result.digestMismatch).toBe(true)
      await expect(fs.access(path.join(outDir, 'safe.txt'))).rejects.toThrow()
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('blocks Zip-Slip traversal and absolute entry paths without writing outside destination (AC-15)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-zipslip-'))
    try {
      const destDir = path.join(tmp, 'dest')
      await fs.mkdir(destDir, {recursive: true})

      for (const badEntry of ['../../evil.txt', '/etc/passwd', 'C:\\evil.txt', '../sibling/x.txt']) {
        const evilZip = createMaliciousZipBuffer(badEntry, 'pwned')
        await expect(extractArchiveStream(evilZip, destDir)).rejects.toBeInstanceOf(
          ZipSlipError
        )
      }

      await expect(fs.access(path.join(tmp, 'evil.txt'))).rejects.toThrow()
      await expect(fs.access(path.join(tmp, 'sibling/x.txt'))).rejects.toThrow()
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('writes zip verbatim when skip-decompress is true (AC-13)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-skip-'))
    try {
      const zipBuf = createMaliciousZipBuffer('hello.txt', 'world')
      const digest = parseSha256Digest(
        `sha256:${createHash('sha256').update(zipBuf).digest('hex')}`
      )
      const destDir = path.join(tmp, 'out')
      const res = await verifyDigestAndMaterialize({
        stream: Readable.from(zipBuf),
        expectedDigest: digest,
        destinationDir: destDir,
        archived: true,
        rawFileName: 'bundle.zip',
        skipDecompress: true
      })
      expect(res.digestMismatch).toBe(false)
      const written = await fs.readFile(path.join(destDir, 'bundle.zip'))
      expect(written.equals(zipBuf)).toBe(true)
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('preserves execute bits on round-trip for executable files and symlinks while leaving non-executable files non-executable', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-exec-'))
    try {
      const srcDir = path.join(tmp, 'src')
      await fs.mkdir(srcDir, {recursive: true})

      const execFile = path.join(srcDir, 'run.sh')
      const plainFile = path.join(srcDir, 'plain.txt')
      const execLink = path.join(srcDir, 'link-run.sh')

      await fs.writeFile(execFile, '#!/bin/sh\necho ok\n')
      await fs.writeFile(plainFile, 'hello')
      if (process.platform !== 'win32') {
        await fs.chmod(execFile, 0o755)
        await fs.chmod(plainFile, 0o644)
      }
      await fs.symlink(execFile, execLink)

      const spec = await buildZipSpecificationAsync(
        [execFile, plainFile, execLink],
        srcDir
      )
      const zipStream = await createZipArchiveStream(spec, 6)
      const zipBuffer = await collectStream(zipStream)
      const entries = await readZipEntries(zipBuffer)
      const entryByName = new Map(entries.map(entry => [entry.fileName, entry]))

      if (process.platform !== 'win32') {
        const execEntry = entryByName.get('run.sh')
        const linkEntry = entryByName.get('link-run.sh')
        const plainEntry = entryByName.get('plain.txt')
        expect(execEntry?.versionMadeBy ? execEntry.versionMadeBy >> 8 : -1).toBe(3)
        expect(((execEntry?.externalFileAttributes ?? 0) >>> 16) & 0o777).toBe(0o755)
        expect(((linkEntry?.externalFileAttributes ?? 0) >>> 16) & 0o777).toBe(0o755)
        expect(((plainEntry?.externalFileAttributes ?? 0) >>> 16) & 0o777).toBe(0o644)
      }

      const digest = parseSha256Digest(
        `sha256:${createHash('sha256').update(zipBuffer).digest('hex')}`
      )
      const outDir = path.join(tmp, 'out')
      const res = await verifyDigestAndMaterialize({
        stream: Readable.from(zipBuffer),
        expectedDigest: digest,
        destinationDir: outDir,
        archived: true,
        rawFileName: 'exec.zip',
        skipDecompress: false
      })
      expect(res.digestMismatch).toBe(false)

      const outExec = path.join(outDir, 'run.sh')
      const outLink = path.join(outDir, 'link-run.sh')
      const outPlain = path.join(outDir, 'plain.txt')
      expect(await fs.readFile(outExec, 'utf8')).toBe('#!/bin/sh\necho ok\n')
      expect(await fs.readFile(outLink, 'utf8')).toBe('#!/bin/sh\necho ok\n')
      expect(await fs.readFile(outPlain, 'utf8')).toBe('hello')
      expect((await fs.lstat(outLink)).isSymbolicLink()).toBe(false)

      if (process.platform !== 'win32') {
        const execStat = await fs.stat(outExec)
        const linkStat = await fs.stat(outLink)
        const plainStat = await fs.stat(outPlain)
        expect(execStat.mode & 0o111).toBe(0o111)
        expect(execStat.mode & 0o7000).toBe(0)
        expect(linkStat.mode & 0o111).toBe(0o111)
        expect(plainStat.mode & 0o111).toBe(0)
      }
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('never applies setuid, setgid, or sticky bits from zip attributes', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-suid-'))
    try {
      const destDir = path.join(tmp, 'out')
      const unixMadeBy = (3 << 8) | 20
      const suidExecZip = createRawZipBuffer('suid-exec.sh', '#!/bin/sh\n', {
        versionMadeBy: unixMadeBy,
        externalFileAttributes: (0o107755 << 16) >>> 0
      })
      const suidPlainZip = createRawZipBuffer('suid-plain.txt', 'data', {
        versionMadeBy: unixMadeBy,
        externalFileAttributes: (0o106644 << 16) >>> 0
      })

      await extractArchiveStream(suidExecZip, destDir)
      await extractArchiveStream(suidPlainZip, destDir)

      expect(await fs.readFile(path.join(destDir, 'suid-exec.sh'), 'utf8')).toBe(
        '#!/bin/sh\n'
      )
      expect(await fs.readFile(path.join(destDir, 'suid-plain.txt'), 'utf8')).toBe(
        'data'
      )

      if (process.platform !== 'win32') {
        const execStat = await fs.stat(path.join(destDir, 'suid-exec.sh'))
        const plainStat = await fs.stat(path.join(destDir, 'suid-plain.txt'))
        expect(execStat.mode & 0o7000).toBe(0)
        expect(execStat.mode & 0o111).toBe(0o111)
        expect(execStat.mode & 0o400).toBe(0o400)
        expect(plainStat.mode & 0o7000).toBe(0)
        expect(plainStat.mode & 0o111).toBe(0)
      }
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('ignores non-Unix creator OS zip entries and honors Unix/macOS creator OS entries', async () => {
    expect(
      extractUnixExecuteBits({
        versionMadeBy: (0 << 8) | 20,
        externalFileAttributes: ((0o100755 << 16) | 0x20) >>> 0
      })
    ).toBe(0)
    expect(
      extractUnixExecuteBits({
        versionMadeBy: (10 << 8) | 20,
        externalFileAttributes: ((0o100755 << 16) | 0x20) >>> 0
      })
    ).toBe(0)
    expect(
      extractUnixExecuteBits({
        versionMadeBy: (3 << 8) | 20,
        externalFileAttributes: (0o107700 << 16) >>> 0
      })
    ).toBe(0o100)
    expect(
      extractUnixExecuteBits({
        versionMadeBy: (19 << 8) | 20,
        externalFileAttributes: (0o100755 << 16) >>> 0
      })
    ).toBe(0o111)

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-os-'))
    try {
      const destDir = path.join(tmp, 'out')
      const dosZip = createRawZipBuffer('dos.txt', 'from-dos', {
        versionMadeBy: (0 << 8) | 20,
        externalFileAttributes: ((0o100755 << 16) | 0x20) >>> 0
      })
      const ntfsZip = createRawZipBuffer('ntfs.txt', 'from-ntfs', {
        versionMadeBy: (10 << 8) | 20,
        externalFileAttributes: ((0o100755 << 16) | 0x20) >>> 0
      })
      const macZip = createRawZipBuffer('macos.sh', '#!/bin/sh\n', {
        versionMadeBy: (19 << 8) | 20,
        externalFileAttributes: (0o100755 << 16) >>> 0
      })

      await extractArchiveStream(dosZip, destDir)
      await extractArchiveStream(ntfsZip, destDir)
      await extractArchiveStream(macZip, destDir)

      expect(await fs.readFile(path.join(destDir, 'dos.txt'), 'utf8')).toBe('from-dos')
      expect(await fs.readFile(path.join(destDir, 'ntfs.txt'), 'utf8')).toBe('from-ntfs')
      expect(await fs.readFile(path.join(destDir, 'macos.sh'), 'utf8')).toBe('#!/bin/sh\n')

      if (process.platform !== 'win32') {
        expect((await fs.stat(path.join(destDir, 'dos.txt'))).mode & 0o111).toBe(0)
        expect((await fs.stat(path.join(destDir, 'ntfs.txt'))).mode & 0o111).toBe(0)
        expect((await fs.stat(path.join(destDir, 'macos.sh'))).mode & 0o111).toBe(0o111)
      }
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('warns and continues archiving remaining files when an entry disappears with ENOENT', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-enoent-'))
    const stdoutChunks: string[] = []
    const origStdoutWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = (chunk: Uint8Array | string): boolean => {
      stdoutChunks.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      )
      return true
    }
    try {
      const srcDir = path.join(tmp, 'src')
      await fs.mkdir(srcDir, {recursive: true})

      const presentFile = path.join(srcDir, 'present.txt')
      const vanishedFile = path.join(srcDir, 'vanished.txt')
      const targetFile = path.join(tmp, 'link-target.txt')
      const vanishedLink = path.join(srcDir, 'vanished-link.txt')

      await fs.writeFile(presentFile, 'kept')
      await fs.writeFile(vanishedFile, 'gone')
      await fs.writeFile(targetFile, 'target')
      await fs.symlink(targetFile, vanishedLink)

      const spec = await buildZipSpecificationAsync(
        [vanishedFile, vanishedLink, presentFile],
        srcDir
      )
      await fs.rm(vanishedFile)
      await fs.rm(targetFile)

      const zipStream = await createZipArchiveStream(spec, 6)
      const zipBuffer = await collectStream(zipStream)
      const outDir = path.join(tmp, 'out')
      await extractArchiveStream(zipBuffer, outDir)

      const warnings = stdoutChunks
        .join('')
        .split(/\r?\n/)
        .filter(line => line.startsWith('::warning::'))
      expect(warnings).toHaveLength(2)
      expect(warnings[0]).toContain('ENOENT warning during zip creation:')
      expect(warnings[1]).toContain('ENOENT warning during zip creation:')
      expect(await fs.readFile(path.join(outDir, 'present.txt'), 'utf8')).toBe('kept')
      await expect(fs.access(path.join(outDir, 'vanished.txt'))).rejects.toThrow()
      await expect(fs.access(path.join(outDir, 'vanished-link.txt'))).rejects.toThrow()
    } finally {
      process.stdout.write = origStdoutWrite
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('respects process umask and does not leak group/other execute bits on extraction', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-umask-'))
    try {
      const execZip = createRawZipBuffer('run.sh', '#!/bin/sh\necho hi\n', {
        versionMadeBy: (3 << 8) | 20,
        externalFileAttributes: (0o100755 << 16) >>> 0
      })

      if (process.platform === 'win32') {
        const outDir = path.join(tmp, 'out')
        await extractArchiveStream(execZip, outDir)
        expect(await fs.readFile(path.join(outDir, 'run.sh'), 'utf8')).toBe(
          '#!/bin/sh\necho hi\n'
        )
        return
      }

      const out077 = path.join(tmp, 'out-077')
      const prevUmask077 = process.umask(0o077)
      try {
        await extractArchiveStream(execZip, out077)
      } finally {
        process.umask(prevUmask077)
      }
      expect((await fs.stat(path.join(out077, 'run.sh'))).mode & 0o777).toBe(0o700)

      const out027 = path.join(tmp, 'out-027')
      const prevUmask027 = process.umask(0o027)
      try {
        await extractArchiveStream(execZip, out027)
      } finally {
        process.umask(prevUmask027)
      }
      expect((await fs.stat(path.join(out027, 'run.sh'))).mode & 0o777).toBe(0o750)
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('does not apply execute bits for S_IFLNK or other non-regular file types in zip attributes', async () => {
    const unixMadeBy = (3 << 8) | 20
    expect(
      extractUnixExecuteBits({
        versionMadeBy: unixMadeBy,
        externalFileAttributes: (0o120777 << 16) >>> 0
      })
    ).toBe(0)
    expect(
      extractUnixExecuteBits({
        versionMadeBy: unixMadeBy,
        externalFileAttributes: (0o040755 << 16) >>> 0
      })
    ).toBe(0)
    expect(
      extractUnixExecuteBits({
        versionMadeBy: unixMadeBy,
        externalFileAttributes: (0o000755 << 16) >>> 0
      })
    ).toBe(0o111)
    expect(
      extractUnixExecuteBits({
        versionMadeBy: unixMadeBy,
        externalFileAttributes: (0o100755 << 16) >>> 0
      })
    ).toBe(0o111)

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-ifmt-'))
    try {
      const destDir = path.join(tmp, 'out')
      const symlinkZip = createRawZipBuffer('symlink-entry.txt', 'target.txt', {
        versionMadeBy: unixMadeBy,
        externalFileAttributes: (0o120777 << 16) >>> 0
      })

      await extractArchiveStream(symlinkZip, destDir)
      const extracted = path.join(destDir, 'symlink-entry.txt')
      expect(await fs.readFile(extracted, 'utf8')).toBe('target.txt')

      if (process.platform !== 'win32') {
        expect((await fs.stat(extracted)).mode & 0o111).toBe(0)
      }
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })
})
