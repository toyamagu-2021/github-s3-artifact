import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {runActionBoundary} from '../helpers/action-harness.js'
import {runDownloadAction} from '../../src/download/action.js'
import {runMergeAction} from '../../src/merge/action.js'
import {
  escapeHtml,
  formatByteSize,
  formatDuration,
  writeArtifactSummary
} from '../../src/shared/summary.js'
import {parseArtifactName, parseBucketName, parseRunScope} from '../../src/shared/types.js'
import {InMemoryArtifactStore} from '../../src/storage/memory-store.js'
import {runUploadAction} from '../../src/upload/action.js'

describe('job summary output', () => {
  let workspace: string
  let summaryFile: string
  let store: InMemoryArtifactStore

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-summary-'))
    summaryFile = path.join(workspace, 'step-summary.md')
    await fs.writeFile(summaryFile, '', 'utf8')
    store = new InMemoryArtifactStore(parseBucketName('summary-bucket'), 'ci')
    store.presignGetObject = (blobKey: string, expiresInSeconds: number) =>
      Promise.resolve(
        `https://signed.example/${blobKey}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=${expiresInSeconds}`
      )
  })

  afterEach(async () => {
    await fs.rm(workspace, {recursive: true, force: true})
  })

  const baseEnv = (extra: Record<string, string> = {}) => ({
    S3_ARTIFACT_BUCKET: 'summary-bucket',
    S3_ARTIFACT_KEY_PREFIX: 'ci',
    GITHUB_WORKSPACE: workspace,
    GITHUB_REPOSITORY: 'org/app',
    GITHUB_RUN_ID: '700',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_STEP_SUMMARY: summaryFile,
    ...extra
  })

  it('writes a summary table for upload by default with s3:// URL', async () => {
    await fs.writeFile(path.join(workspace, 'hello.txt'), 'hello world')

    const res = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'build-dist', path: 'hello.txt'},
      run: () => runUploadAction({createStore: () => store})
    })

    expect(res.exitCode).toBe(0)
    const digest = res.outputs['artifact-digest']!
    const url = res.outputs['artifact-url']!
    const summary = await fs.readFile(summaryFile, 'utf8')

    expect(summary).toContain('<h3>S3 Artifact</h3>')
    expect(summary).toContain('<table>')
    expect(summary).toContain('<th>Artifact</th>')
    expect(summary).toContain('<th>Size</th>')
    expect(summary).toContain('<th>SHA-256 Digest</th>')
    expect(summary).toContain('<th>URL</th>')
    expect(summary).toContain('<td>build-dist</td>')
    expect(summary).toMatch(/<td>\d+ B<\/td>/)
    expect(summary).toContain(`<td><code>${digest}</code></td>`)
    expect(summary).toContain(`<td><code>${url}</code></td>`)

    await fs.writeFile(path.join(workspace, 'second.txt'), 'second artifact')
    const second = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'second-dist', path: 'second.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(second.exitCode).toBe(0)
    const combined = await fs.readFile(summaryFile, 'utf8')
    expect(combined).toContain('<td>build-dist</td>')
    expect(combined).toContain('<td>second-dist</td>')
    expect(combined.match(/<table>/g)).toHaveLength(2)
  })

  it('writes a clickable link with expiry duration when artifact-url-format is presigned', async () => {
    await fs.writeFile(path.join(workspace, 'bundle.bin'), 'A'.repeat(2048))

    const res = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {
        name: 'signed-bundle',
        path: 'bundle.bin',
        archive: 'false',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '3660'
      },
      run: () => runUploadAction({createStore: () => store})
    })

    expect(res.exitCode).toBe(0)
    const url = res.outputs['artifact-url']!
    const digest = res.outputs['artifact-digest']!
    const summary = await fs.readFile(summaryFile, 'utf8')

    expect(summary).toContain('<td>bundle.bin</td>')
    expect(summary).toContain('<td>2.00 KiB (2,048 B)</td>')
    expect(summary).toContain(`<td><code>${digest}</code></td>`)
    expect(summary).toContain(
      `<a href="${escapeHtml(url)}">Download</a> (expires in 1h 1m)`
    )
    expect(summary).toContain('&amp;X-Amz-Expires=3660')
  })

  it('writes a summary table for merge by default and supports presigned URLs', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')
    await fs.writeFile(path.join(workspace, 'b.txt'), 'beta')

    const upA = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-a', path: 'a.txt', 'include-in-summary': 'false'},
      run: () => runUploadAction({createStore: () => store})
    })
    const upB = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-b', path: 'b.txt', 'include-in-summary': 'false'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(upA.exitCode).toBe(0)
    expect(upB.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const merged = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {
        name: 'merged-all',
        pattern: 'pkg-*',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '300'
      },
      run: () => runMergeAction({createStore: () => store})
    })

    expect(merged.exitCode).toBe(0)
    const digest = merged.outputs['artifact-digest']!
    const url = merged.outputs['artifact-url']!
    const summary = await fs.readFile(summaryFile, 'utf8')

    expect(summary).toContain('<td>merged-all</td>')
    expect(summary).toContain(`<td><code>${digest}</code></td>`)
    expect(summary).toContain(
      `<a href="${escapeHtml(url)}">Download</a> (expires in 5m)`
    )
  })

  it('skips summary when include-in-summary is false or S3_ARTIFACT_INCLUDE_IN_SUMMARY is false', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')

    const uploadInputFalse = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'skip-input', path: 'a.txt', 'include-in-summary': 'false'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(uploadInputFalse.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const uploadEnvFalse = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_INCLUDE_IN_SUMMARY: 'false'}),
      inputs: {name: 'skip-env', path: 'a.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(uploadEnvFalse.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const mergeEnvFalse = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_INCLUDE_IN_SUMMARY: 'false'}),
      inputs: {name: 'merged-skip-env', pattern: 'skip-env'},
      run: () => runMergeAction({createStore: () => store})
    })
    expect(mergeEnvFalse.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const mergeInputFalse = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {
        name: 'merged-skip-input',
        pattern: 'skip-input',
        'include-in-summary': 'false'
      },
      run: () => runMergeAction({createStore: () => store})
    })
    expect(mergeInputFalse.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const inputOverridesEnv = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_INCLUDE_IN_SUMMARY: 'false'}),
      inputs: {name: 'override-true', path: 'a.txt', 'include-in-summary': 'true'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(inputOverridesEnv.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toContain('<td>override-true</td>')
  })

  it('rejects invalid boolean values for include-in-summary and treats whitespace env as unset', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')

    const badUpload = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'bad-bool', path: 'a.txt', 'include-in-summary': 'yes'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(badUpload.exitCode).not.toBe(0)
    expect(`${badUpload.stdout}\n${badUpload.stderr}`).toContain('include-in-summary')

    const badMerge = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_INCLUDE_IN_SUMMARY: '1'}),
      inputs: {name: 'bad-merge-bool', pattern: '*'},
      run: () => runMergeAction({createStore: () => store})
    })
    expect(badMerge.exitCode).not.toBe(0)
    expect(`${badMerge.stdout}\n${badMerge.stderr}`).toContain('include-in-summary')

    const blankEnv = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_INCLUDE_IN_SUMMARY: '   '}),
      inputs: {name: 'blank-env', path: 'a.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(blankEnv.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toContain('<td>blank-env</td>')
  })

  it('does not write summary when if-no-files-found is warn or ignore with zero matched files', async () => {
    const warnRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {
        name: 'empty-warn',
        path: 'does-not-exist/**',
        'if-no-files-found': 'warn'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(warnRes.exitCode).toBe(0)
    expect(warnRes.warnings.length).toBeGreaterThan(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const ignoreRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {
        name: 'empty-ignore',
        path: 'does-not-exist/**',
        'if-no-files-found': 'ignore'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(ignoreRes.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')
  })

  it('succeeds without throwing when GITHUB_STEP_SUMMARY is unset or empty', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')

    const envWithoutSummary = {
      S3_ARTIFACT_BUCKET: 'summary-bucket',
      S3_ARTIFACT_KEY_PREFIX: 'ci',
      GITHUB_WORKSPACE: workspace,
      GITHUB_REPOSITORY: 'org/app',
      GITHUB_RUN_ID: '700',
      GITHUB_RUN_ATTEMPT: '1'
    }

    const unsetRes = await runActionBoundary({
      cwd: workspace,
      env: envWithoutSummary,
      inputs: {name: 'no-summary-env', path: 'a.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(unsetRes.exitCode).toBe(0)

    const emptyRes = await runActionBoundary({
      cwd: workspace,
      env: {...envWithoutSummary, GITHUB_STEP_SUMMARY: '   '},
      inputs: {name: 'empty-summary-env', path: 'a.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(emptyRes.exitCode).toBe(0)
  })

  it('does not write summary during download', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')
    const up = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'dl-target', path: 'a.txt', 'include-in-summary': 'false'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(up.exitCode).toBe(0)

    const dl = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'dl-target', path: path.join(workspace, 'out')},
      run: () => runDownloadAction({createStore: () => store})
    })
    expect(dl.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')
  })

  it('escapes special HTML/Markdown characters, blocks unsafe URL schemes, and isolates repeated writes', async () => {
    await writeArtifactSummary(
      {
        name: `weird & <script>"'name\n\nbreak`,
        size: 1536,
        digestHex: 'a'.repeat(64),
        artifactUrl: {
          format: 'presigned',
          url: 'javascript:alert(1)',
          expiresInSeconds: 90
        }
      },
      {GITHUB_STEP_SUMMARY: summaryFile}
    )

    const secondSummaryFile = path.join(workspace, 'step-summary-2.md')
    await fs.writeFile(secondSummaryFile, '', 'utf8')
    await writeArtifactSummary(
      {
        name: 'clean-artifact',
        size: 0,
        digestHex: 'b'.repeat(64),
        artifactUrl: {
          format: 's3',
          url: 's3://bucket/a&b<c>'
        }
      },
      {GITHUB_STEP_SUMMARY: secondSummaryFile}
    )

    const first = await fs.readFile(summaryFile, 'utf8')
    expect(first).toContain(
      '<td>weird &amp; &lt;script&gt;&quot;&#39;name break</td>'
    )
    expect(first).toContain('<td>1.50 KiB (1,536 B)</td>')
    expect(first).not.toContain('<script>')
    expect(first).not.toContain('<a href="javascript:')
    expect(first).toContain(
      '<code>javascript:alert(1)</code> (expires in 1m 30s)'
    )

    const second = await fs.readFile(secondSummaryFile, 'utf8')
    expect(second).toContain('<td>clean-artifact</td>')
    expect(second).toContain('<td>0 B</td>')
    expect(second).toContain('<code>s3://bucket/a&amp;b&lt;c&gt;</code>')
    expect(second).not.toContain('weird')
  })

  it('formats byte sizes and durations cleanly', () => {
    expect(formatByteSize(0)).toBe('0 B')
    expect(formatByteSize(512)).toBe('512 B')
    expect(formatByteSize(1024)).toBe('1.00 KiB (1,024 B)')
    expect(formatByteSize(1024 * 1024 - 1)).toBe('1.00 MiB (1,048,575 B)')
    expect(formatByteSize(1048575)).toBe('1.00 MiB (1,048,575 B)')
    expect(formatByteSize(1024 * 1024)).toBe('1.00 MiB (1,048,576 B)')

    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(45)).toBe('45s')
    expect(formatDuration(60)).toBe('1m')
    expect(formatDuration(90)).toBe('1m 30s')
    expect(formatDuration(3600)).toBe('1h')
    expect(formatDuration(86400)).toBe('1d')
    expect(formatDuration(604800)).toBe('7d')
  })

  it('warns and succeeds when GITHUB_STEP_SUMMARY is unwritable, a directory, or missing, without blocking delete-merged', async () => {
    await fs.writeFile(path.join(workspace, 'hello.txt'), 'hello world')

    const missingParent = path.join(workspace, 'missing-dir', 'step-summary.md')
    const missingRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_STEP_SUMMARY: missingParent}),
      inputs: {name: 'missing-parent', path: 'hello.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(missingRes.exitCode).toBe(0)
    expect(missingRes.outputs['artifact-id']).toBeTruthy()
    expect(missingRes.warnings.some(w => w.includes('Failed to write artifact job summary'))).toBe(
      true
    )

    const summaryDir = path.join(workspace, 'summary-as-dir')
    await fs.mkdir(summaryDir)
    const dirRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_STEP_SUMMARY: summaryDir}),
      inputs: {name: 'summary-dir', path: 'hello.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(dirRes.exitCode).toBe(0)
    expect(dirRes.warnings.some(w => w.includes('Failed to write artifact job summary'))).toBe(
      true
    )

    const readonlyFile = path.join(workspace, 'readonly-summary.md')
    await fs.writeFile(readonlyFile, '', 'utf8')
    await fs.chmod(readonlyFile, 0o444)
    const readonlyRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_STEP_SUMMARY: readonlyFile}),
      inputs: {name: 'readonly-summary', path: 'hello.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(readonlyRes.exitCode).toBe(0)
    expect(
      readonlyRes.warnings.some(w => w.includes('Failed to write artifact job summary'))
    ).toBe(true)

    const paddedPath = `  ${summaryFile}  `
    const paddedRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_STEP_SUMMARY: paddedPath}),
      inputs: {name: 'padded-path', path: 'hello.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(paddedRes.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toContain('<td>padded-path</td>')

    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')
    await fs.writeFile(path.join(workspace, 'b.txt'), 'beta')
    const upA = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-a', path: 'a.txt', 'include-in-summary': 'false'},
      run: () => runUploadAction({createStore: () => store})
    })
    const upB = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-b', path: 'b.txt', 'include-in-summary': 'false'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(upA.exitCode).toBe(0)
    expect(upB.exitCode).toBe(0)

    const mergeMissing = path.join(workspace, 'merge-missing', 'step-summary.md')
    const merged = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_STEP_SUMMARY: mergeMissing}),
      inputs: {
        name: 'merged-deleted',
        pattern: 'pkg-*',
        'delete-merged': 'true'
      },
      run: () => runMergeAction({createStore: () => store})
    })
    expect(merged.exitCode).toBe(0)
    expect(merged.stdout).toContain('2 artifact(s) have been deleted')
    expect(merged.warnings.some(w => w.includes('Failed to write artifact job summary'))).toBe(
      true
    )

    const scope = parseRunScope({
      repository: 'org/app',
      runId: '700',
      runAttempt: '1'
    })
    expect(
      await store.getManifestWithMeta(scope, parseArtifactName('pkg-a'))
    ).toBeNull()
    expect(
      await store.getManifestWithMeta(scope, parseArtifactName('pkg-b'))
    ).toBeNull()
    expect(
      await store.getManifestWithMeta(scope, parseArtifactName('merged-deleted'))
    ).not.toBeNull()
  })

  it('does not write a summary table when delete-merged fails after a successful merge upload', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')
    await fs.writeFile(path.join(workspace, 'b.txt'), 'beta')
    const upA = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-a', path: 'a.txt', 'include-in-summary': 'false'},
      run: () => runUploadAction({createStore: () => store})
    })
    const upB = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-b', path: 'b.txt', 'include-in-summary': 'false'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(upA.exitCode).toBe(0)
    expect(upB.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    store.deleteArtifact = async () => {
      throw new Error('DeleteObject 403 AccessDenied')
    }

    const merged = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {
        name: 'merged-fail-delete',
        pattern: 'pkg-*',
        'delete-merged': 'true'
      },
      run: () => runMergeAction({createStore: () => store})
    })
    expect(merged.exitCode).not.toBe(0)
    expect(`${merged.stdout}\n${merged.stderr}`).toContain('DeleteObject 403')
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')
  })
})
