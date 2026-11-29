import {ZipArchive, type ArchiverError} from 'archiver'
import * as core from '@actions/core'
import * as fs from 'node:fs/promises'
import {PassThrough} from 'node:stream'
import type {ZipFileEntrySpec} from './search.js'

const ARCHIVE_CHUNK_SIZE = 8 * 1024 * 1024
export const DEFAULT_COMPRESSION_LEVEL = 6

/** ZIP32 sentinel: uncompressed size or offset that no longer fits in 32 bits. */
export const ZIP64_SIZE_THRESHOLD = 0xffffffff
/** ZIP32 sentinel: entry count that no longer fits in 16 bits. */
export const ZIP64_ENTRY_COUNT_THRESHOLD = 0xffff

export interface ZipArchiveStreamOptions {
  readonly forceZip64?: boolean
}

interface PreparedZipEntry {
  readonly sourcePath: string
  readonly archivePath: string
  readonly mode: number
  readonly size: number
}

function isEnoentError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err && err.code === 'ENOENT'
}

export function shouldForceZip64(
  totalUncompressedSize: number,
  entryCount: number
): boolean {
  return (
    totalUncompressedSize >= ZIP64_SIZE_THRESHOLD ||
    entryCount >= ZIP64_ENTRY_COUNT_THRESHOLD
  )
}

async function prepareZipEntries(
  entries: readonly ZipFileEntrySpec[]
): Promise<readonly PreparedZipEntry[]> {
  const prepared: PreparedZipEntry[] = []
  for (const entry of entries) {
    try {
      const resolvedSource = entry.isSymbolicLink
        ? await fs.realpath(entry.sourcePath)
        : entry.sourcePath
      const stat = await fs.stat(resolvedSource)
      prepared.push({
        sourcePath: resolvedSource,
        archivePath: entry.archivePath,
        mode: stat.mode & 0o777,
        size: stat.size
      })
    } catch (err: unknown) {
      if (isEnoentError(err)) {
        core.warning(`ENOENT warning during zip creation: ${err.message}`)
        continue
      }
      throw err
    }
  }
  return prepared
}

export async function createZipArchiveStream(
  entries: readonly ZipFileEntrySpec[],
  compressionLevel: number = DEFAULT_COMPRESSION_LEVEL,
  options?: ZipArchiveStreamOptions
): Promise<NodeJS.ReadableStream> {
  const prepared = await prepareZipEntries(entries)
  const totalUncompressedSize = prepared.reduce(
    (sum, entry) => sum + entry.size,
    0
  )
  // archiver writes ZIP64 extra fields for entries >4GiB, but omits ZIP64 EOCD
  // unless forceZip64 is set or the compressed archive itself exceeds 32-bit limits.
  const forceZip64 =
    options?.forceZip64 === true ||
    shouldForceZip64(totalUncompressedSize, prepared.length)

  const archive = new ZipArchive({
    highWaterMark: ARCHIVE_CHUNK_SIZE,
    zlib: {level: compressionLevel},
    forceZip64
  })

  const output = new PassThrough({
    highWaterMark: ARCHIVE_CHUNK_SIZE
  })

  archive.on('warning', (err: ArchiverError) => {
    if (err.code === 'ENOENT') {
      core.warning(`ENOENT warning during zip creation: ${err.message}`)
      return
    }
    // archiver emits warning for every lstat failure; only ENOENT is skippable.
    archive.abort()
    output.destroy(err)
  })

  archive.on('error', (err: ArchiverError) => {
    output.destroy(err)
  })

  archive.pipe(output)

  for (const entry of prepared) {
    archive.file(entry.sourcePath, {
      name: entry.archivePath,
      mode: entry.mode
    })
  }

  void archive.finalize()
  return output
}
