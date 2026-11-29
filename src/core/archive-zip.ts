import {ZipArchive, type ArchiverError} from 'archiver'
import * as core from '@actions/core'
import * as fs from 'node:fs/promises'
import {PassThrough} from 'node:stream'
import type {ZipFileEntrySpec} from './search.js'

const ARCHIVE_CHUNK_SIZE = 8 * 1024 * 1024
export const DEFAULT_COMPRESSION_LEVEL = 6

function isEnoentError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err && err.code === 'ENOENT'
}

export async function createZipArchiveStream(
  entries: readonly ZipFileEntrySpec[],
  compressionLevel: number = DEFAULT_COMPRESSION_LEVEL
): Promise<NodeJS.ReadableStream> {
  const archive = new ZipArchive({
    highWaterMark: ARCHIVE_CHUNK_SIZE,
    zlib: {level: compressionLevel}
  })

  const output = new PassThrough({
    highWaterMark: ARCHIVE_CHUNK_SIZE
  })

  archive.on('warning', (err: ArchiverError) => {
    if (err.code === 'ENOENT') {
      core.warning(`ENOENT warning during zip creation: ${err.message}`)
      return
    }
    core.warning(`Warning during zip creation (${err.code}): ${err.message}`)
  })

  archive.on('error', (err: ArchiverError) => {
    output.destroy(err)
  })

  archive.pipe(output)

  for (const entry of entries) {
    let resolvedSource: string
    let mode: number
    try {
      resolvedSource = entry.isSymbolicLink
        ? await fs.realpath(entry.sourcePath)
        : entry.sourcePath
      const stat = await fs.stat(resolvedSource)
      mode = stat.mode & 0o777
    } catch (err: unknown) {
      if (isEnoentError(err)) {
        core.warning(`ENOENT warning during zip creation: ${err.message}`)
        continue
      }
      archive.abort()
      output.destroy()
      throw err
    }
    archive.file(resolvedSource, {
      name: entry.archivePath,
      mode
    })
  }

  void archive.finalize()
  return output
}
