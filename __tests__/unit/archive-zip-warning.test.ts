import {describe, expect, it, vi} from 'vitest'
import type * as NodeFs from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {createZipArchiveStream} from '../../src/core/archive-zip.js'
import {buildZipSpecificationAsync} from '../../src/core/search.js'

const {blockedResolved} = vi.hoisted(() => ({
  blockedResolved: {value: ''}
}))

async function mockFsModule(importOriginal: () => Promise<typeof NodeFs>) {
  const actual = await importOriginal()
  const lstat = ((
    filepath: Parameters<typeof actual.lstat>[0],
    optionsOrCallback: unknown,
    maybeCallback?: unknown
  ) => {
    const callback =
      typeof optionsOrCallback === 'function'
        ? optionsOrCallback
        : maybeCallback
    if (
      blockedResolved.value !== '' &&
      path.resolve(String(filepath)) === blockedResolved.value &&
      typeof callback === 'function'
    ) {
      const err: NodeJS.ErrnoException = Object.assign(
        new Error('EACCES: permission denied'),
        {code: 'EACCES'}
      )
      setImmediate(() => {
        ;(callback as (error: NodeJS.ErrnoException) => void)(err)
      })
      return
    }
    return actual.lstat(
      filepath,
      optionsOrCallback as Parameters<typeof actual.lstat>[1],
      maybeCallback as Parameters<typeof actual.lstat>[2]
    )
  }) as typeof actual.lstat
  return {
    ...actual,
    default: {...actual, lstat},
    lstat
  }
}

vi.mock('fs', mockFsModule)
vi.mock('node:fs', mockFsModule)

async function collectStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

describe('createZipArchiveStream warning handling', () => {
  it('rejects the archive stream when a queued lstat fails with a non-ENOENT error', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-eacces-'))
    try {
      const srcDir = path.join(tmp, 'src')
      await fs.mkdir(srcDir, {recursive: true})
      const blockedFile = path.join(srcDir, 'blocked.txt')
      const presentFile = path.join(srcDir, 'present.txt')
      await fs.writeFile(blockedFile, 'secret')
      await fs.writeFile(presentFile, 'kept')
      blockedResolved.value = path.resolve(blockedFile)

      const spec = await buildZipSpecificationAsync(
        [blockedFile, presentFile],
        srcDir
      )
      const zipStream = await createZipArchiveStream(spec, 6)
      await expect(collectStream(zipStream)).rejects.toMatchObject({
        code: 'EACCES'
      })
    } finally {
      blockedResolved.value = ''
      await fs.rm(tmp, {recursive: true, force: true})
    }
  })
})
