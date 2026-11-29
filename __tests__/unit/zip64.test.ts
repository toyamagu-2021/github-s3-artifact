import {describe, expect, it} from 'vitest'
import {createHash} from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {Readable} from 'node:stream'
import yauzl from 'yauzl'
import {buildZipSpecificationAsync} from '../../src/core/search.js'
import {
  createZipArchiveStream,
  shouldForceZip64,
  ZIP64_ENTRY_COUNT_THRESHOLD,
  ZIP64_SIZE_THRESHOLD
} from '../../src/core/archive-zip.js'
import {
  extractArchiveStream,
  verifyDigestAndMaterialize
} from '../../src/core/extract-zip.js'
import {parseSha256Digest} from '../../src/shared/types.js'

const ZIP64_EOCD = Buffer.from([0x50, 0x4b, 0x06, 0x06])
const ZIP64_LOCATOR = Buffer.from([0x50, 0x4b, 0x06, 0x07])
const FOUR_GIB = 4 * 1024 ** 3
const LARGE_UNCOMPRESSED_SIZE = FOUR_GIB + 1024 * 1024
const START_MARKER = Buffer.from('ZIP64-START-MARKER')
const END_MARKER = Buffer.from('ZIP64-END-MARKER')
const RUN_ZIP64_LARGE_TEST = process.env.RUN_ZIP64_LARGE_TEST === '1'

async function collectStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function hasZip64EndRecords(zipBuffer: Buffer): boolean {
  const tail = zipBuffer.subarray(Math.max(0, zipBuffer.length - 256))
  return tail.includes(ZIP64_EOCD) && tail.includes(ZIP64_LOCATOR)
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

describe('ZIP64 threshold logic', () => {
  it('enables ZIP64 at the 32-bit size and 16-bit entry-count sentinels', () => {
    expect(shouldForceZip64(0, 0)).toBe(false)
    expect(shouldForceZip64(ZIP64_SIZE_THRESHOLD - 1, 1)).toBe(false)
    expect(shouldForceZip64(ZIP64_SIZE_THRESHOLD, 1)).toBe(true)
    expect(shouldForceZip64(ZIP64_SIZE_THRESHOLD + 1, 1)).toBe(true)
    expect(shouldForceZip64(1, ZIP64_ENTRY_COUNT_THRESHOLD - 1)).toBe(false)
    expect(shouldForceZip64(1, ZIP64_ENTRY_COUNT_THRESHOLD)).toBe(true)
    expect(shouldForceZip64(1, ZIP64_ENTRY_COUNT_THRESHOLD + 1)).toBe(true)
  })
})

describe('ZIP64 archive format', () => {
  it('omits ZIP64 end records for normal-sized archives', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-zip64-small-'))
    try {
      const srcDir = path.join(tmp, 'src')
      await fs.mkdir(srcDir, {recursive: true})
      await fs.writeFile(path.join(srcDir, 'hello.txt'), 'hello')

      const spec = await buildZipSpecificationAsync(
        [path.join(srcDir, 'hello.txt')],
        srcDir
      )
      const zipBuffer = await collectStream(await createZipArchiveStream(spec, 6))
      expect(hasZip64EndRecords(zipBuffer)).toBe(false)
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })

  it('writes ZIP64 end records when forceZip64 is set and round-trips content, digest, and execute bits', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-zip64-force-'))
    try {
      const srcDir = path.join(tmp, 'src')
      await fs.mkdir(srcDir, {recursive: true})

      const execFile = path.join(srcDir, 'run.sh')
      const plainFile = path.join(srcDir, 'plain.txt')
      await fs.writeFile(execFile, '#!/bin/sh\necho zip64\n')
      await fs.writeFile(plainFile, 'zip64-plain')
      if (process.platform !== 'win32') {
        await fs.chmod(execFile, 0o755)
        await fs.chmod(plainFile, 0o644)
      }

      const spec = await buildZipSpecificationAsync([execFile, plainFile], srcDir)
      const zipBuffer = await collectStream(
        await createZipArchiveStream(spec, 6, {forceZip64: true})
      )
      expect(hasZip64EndRecords(zipBuffer)).toBe(true)

      const entries = await readZipEntries(zipBuffer)
      const entryByName = new Map(entries.map(entry => [entry.fileName, entry]))
      expect(entryByName.get('run.sh')?.uncompressedSize).toBe(
        Buffer.byteLength('#!/bin/sh\necho zip64\n')
      )
      expect(entryByName.get('plain.txt')?.uncompressedSize).toBe(
        Buffer.byteLength('zip64-plain')
      )

      if (process.platform !== 'win32') {
        const execEntry = entryByName.get('run.sh')
        const plainEntry = entryByName.get('plain.txt')
        expect(((execEntry?.externalFileAttributes ?? 0) >>> 16) & 0o777).toBe(
          0o755
        )
        expect(((plainEntry?.externalFileAttributes ?? 0) >>> 16) & 0o777).toBe(
          0o644
        )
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
        rawFileName: 'zip64.zip',
        skipDecompress: false
      })
      expect(res.digestMismatch).toBe(false)
      expect(res.actualDigest).toBe(digest)
      expect(await fs.readFile(path.join(outDir, 'run.sh'), 'utf8')).toBe(
        '#!/bin/sh\necho zip64\n'
      )
      expect(await fs.readFile(path.join(outDir, 'plain.txt'), 'utf8')).toBe(
        'zip64-plain'
      )

      if (process.platform !== 'win32') {
        const execStat = await fs.stat(path.join(outDir, 'run.sh'))
        const plainStat = await fs.stat(path.join(outDir, 'plain.txt'))
        expect(execStat.mode & 0o111).toBe(0o111)
        expect(execStat.mode & 0o7000).toBe(0)
        expect(plainStat.mode & 0o111).toBe(0)
      }
    } finally {
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })
})

describe.skipIf(!RUN_ZIP64_LARGE_TEST)('ZIP64 real >4GiB archive', () => {
  it(
    'creates and extracts a >4GiB sparse file without manually forcing ZIP64',
    async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-zip64-large-'))
      const sparsePath = path.join(tmp, 'sparse.bin')
      try {
        const handle = await fs.open(sparsePath, 'w')
        try {
          await handle.truncate(LARGE_UNCOMPRESSED_SIZE)
          await handle.write(START_MARKER, 0, START_MARKER.length, 0)
          await handle.write(
            END_MARKER,
            0,
            END_MARKER.length,
            LARGE_UNCOMPRESSED_SIZE - END_MARKER.length
          )
        } finally {
          await handle.close()
        }

        const zipStream = await createZipArchiveStream(
          [
            {
              sourcePath: sparsePath,
              archivePath: 'large.bin',
              isSymbolicLink: false
            }
          ],
          1
        )
        const zipBuffer = await collectStream(zipStream)
        expect(hasZip64EndRecords(zipBuffer)).toBe(true)

        const entries = await readZipEntries(zipBuffer)
        expect(entries).toHaveLength(1)
        expect(entries[0]?.fileName).toBe('large.bin')
        expect(entries[0]?.uncompressedSize).toBe(LARGE_UNCOMPRESSED_SIZE)

        const outDir = path.join(tmp, 'out')
        await extractArchiveStream(zipBuffer, outDir)
        const extracted = path.join(outDir, 'large.bin')
        const extractedStat = await fs.stat(extracted)
        expect(extractedStat.size).toBe(LARGE_UNCOMPRESSED_SIZE)

        const outHandle = await fs.open(extracted, 'r')
        try {
          const start = Buffer.alloc(START_MARKER.length)
          const end = Buffer.alloc(END_MARKER.length)
          await outHandle.read(start, 0, start.length, 0)
          await outHandle.read(
            end,
            0,
            end.length,
            LARGE_UNCOMPRESSED_SIZE - END_MARKER.length
          )
          expect(start.equals(START_MARKER)).toBe(true)
          expect(end.equals(END_MARKER)).toBe(true)
        } finally {
          await outHandle.close()
        }
      } finally {
        await fs.rm(tmp, {recursive: true, force: true})
      }
    },
    10 * 60 * 1000
  )
})
