import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {runActionBoundary} from '../helpers/action-harness.js'
import {runDownloadAction} from '../../src/download/action.js'
import {runMergeAction} from '../../src/merge/action.js'
import {
  detectRepositoryVisibility,
  escapeHtml,
  formatByteSize,
  formatDuration,
  parseRepositoryVisibilityFromEventPayload,
  parseSummaryMode,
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

  const writeEventFile = async (
    filename: string,
    content: unknown
  ): Promise<string> => {
    const filePath = path.join(workspace, filename)
    const raw = typeof content === 'string' ? content : JSON.stringify(content)
    await fs.writeFile(filePath, raw, 'utf8')
    return filePath
  }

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
    expect(summary).not.toContain('with-links')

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

  it('renders presigned download links in auto mode for confirmed private and internal repositories', async () => {
    await fs.writeFile(path.join(workspace, 'bundle.bin'), 'A'.repeat(2048))
    const privateEvent = await writeEventFile('event-private.json', {
      repository: {visibility: 'private'}
    })

    const res = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: privateEvent}),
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
    expect(summary).not.toContain('with-links')

    await fs.writeFile(summaryFile, '', 'utf8')
    const internalEvent = await writeEventFile('event-internal.json', {
      repository: {visibility: 'internal', private: false}
    })
    await fs.writeFile(path.join(workspace, 'internal.bin'), 'B'.repeat(1024))
    const internalRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: internalEvent}),
      inputs: {
        name: 'internal-bundle',
        path: 'internal.bin',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '120'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(internalRes.exitCode).toBe(0)
    const internalSummary = await fs.readFile(summaryFile, 'utf8')
    expect(internalSummary).toContain(
      `<a href="${escapeHtml(internalRes.outputs['artifact-url']!)}">Download</a> (expires in 2m)`
    )
    expect(internalSummary).not.toContain('with-links')

    await fs.writeFile(summaryFile, '', 'utf8')
    const privateBoolEvent = await writeEventFile('event-private-bool.json', {
      repository: {private: true}
    })
    const boolRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: privateBoolEvent}),
      inputs: {
        name: 'private-bool-bundle',
        path: 'internal.bin',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '60'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(boolRes.exitCode).toBe(0)
    const boolSummary = await fs.readFile(summaryFile, 'utf8')
    expect(boolSummary).toContain(
      `<a href="${escapeHtml(boolRes.outputs['artifact-url']!)}">Download</a> (expires in 1m)`
    )
  })

  it('omits presigned links in auto mode for public and unknown repos while preserving outputs.artifact-url', async () => {
    await fs.writeFile(path.join(workspace, 'pub.txt'), 'public payload')
    const publicEvent = await writeEventFile('event-public.json', {
      repository: {visibility: 'public', private: false}
    })

    const pubRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: publicEvent}),
      inputs: {
        name: 'public-art',
        path: 'pub.txt',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '300'
      },
      run: () => runUploadAction({createStore: () => store})
    })

    expect(pubRes.exitCode).toBe(0)
    const signedUrl = pubRes.outputs['artifact-url']!
    expect(signedUrl).toContain('https://signed.example/')
    expect(signedUrl).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256')

    const pubSummary = await fs.readFile(summaryFile, 'utf8')
    expect(pubSummary).toContain('<td>public-art</td>')
    expect(pubSummary).toContain('<code>s3://summary-bucket/ci/org/app/runs/700/blobs/')
    expect(pubSummary).not.toContain('https://signed.example/')
    expect(pubSummary).not.toContain('X-Amz-Algorithm')
    expect(pubSummary).not.toContain('<a href=')
    expect(pubSummary).toContain('repository is public')
    expect(pubSummary).toContain('summary: with-links')
    expect(pubRes.stdout).toContain('repository is public')
    expect(pubRes.stdout).toContain('summary: with-links')

    // Public via boolean fallback (private: false)
    await fs.writeFile(summaryFile, '', 'utf8')
    const publicBoolEvent = await writeEventFile('event-public-bool.json', {
      repository: {private: false}
    })
    const pubBoolRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: publicBoolEvent}),
      inputs: {
        name: 'public-bool-art',
        path: 'pub.txt',
        'artifact-url-format': 'presigned'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(pubBoolRes.exitCode).toBe(0)
    expect(pubBoolRes.outputs['artifact-url']).toContain('https://signed.example/')
    const pubBoolSummary = await fs.readFile(summaryFile, 'utf8')
    expect(pubBoolSummary).not.toContain('https://signed.example/')
    expect(pubBoolSummary).toContain('<code>s3://summary-bucket/')
    expect(pubBoolSummary).toContain('repository is public')

    // Unknown visibility: missing GITHUB_EVENT_PATH
    await fs.writeFile(summaryFile, '', 'utf8')
    const unknownRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {
        name: 'unknown-vis-art',
        path: 'pub.txt',
        'artifact-url-format': 'presigned'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(unknownRes.exitCode).toBe(0)
    expect(unknownRes.outputs['artifact-url']).toContain('https://signed.example/')
    const unknownSummary = await fs.readFile(summaryFile, 'utf8')
    expect(unknownSummary).toContain('<code>s3://summary-bucket/')
    expect(unknownSummary).not.toContain('https://signed.example/')
    expect(unknownSummary).toContain('repository visibility is unknown')
    expect(unknownSummary).toContain('summary: with-links')
    expect(unknownRes.stdout).toContain('repository visibility is unknown')
    expect(unknownRes.stdout).toContain('summary: with-links')

    // Unknown visibility: malformed JSON in GITHUB_EVENT_PATH
    await fs.writeFile(summaryFile, '', 'utf8')
    const badJsonEvent = await writeEventFile('event-bad.json', '{not valid json')
    const badJsonRes = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: badJsonEvent}),
      inputs: {
        name: 'bad-json-art',
        path: 'pub.txt',
        'artifact-url-format': 'presigned'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(badJsonRes.exitCode).toBe(0)
    expect(badJsonRes.outputs['artifact-url']).toContain('https://signed.example/')
    const badJsonSummary = await fs.readFile(summaryFile, 'utf8')
    expect(badJsonSummary).not.toContain('https://signed.example/')
    expect(badJsonSummary).toContain('<code>s3://summary-bucket/')
    expect(badJsonSummary).toContain('repository visibility is unknown')
  })

  it('never renders presigned links in metadata mode even on private repositories, while keeping outputs.artifact-url', async () => {
    await fs.writeFile(path.join(workspace, 'secret.txt'), 'private data')
    const privateEvent = await writeEventFile('event-private-meta.json', {
      repository: {visibility: 'private'}
    })

    const res = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: privateEvent}),
      inputs: {
        name: 'meta-only',
        path: 'secret.txt',
        'artifact-url-format': 'presigned',
        summary: 'metadata'
      },
      run: () => runUploadAction({createStore: () => store})
    })

    expect(res.exitCode).toBe(0)
    expect(res.outputs['artifact-url']).toContain('https://signed.example/')
    const summary = await fs.readFile(summaryFile, 'utf8')
    expect(summary).toContain('<td>meta-only</td>')
    expect(summary).toContain('<code>s3://summary-bucket/ci/org/app/runs/700/blobs/')
    expect(summary).not.toContain('https://signed.example/')
    expect(summary).not.toContain('<a href=')
    expect(summary).not.toContain('with-links')
    expect(res.stdout).not.toContain('summary: with-links')
  })

  it('renders presigned links in with-links mode even on public or unknown repositories, and s3:// for s3 format', async () => {
    await fs.writeFile(path.join(workspace, 'release.txt'), 'public release')
    const publicEvent = await writeEventFile('event-public-links.json', {
      repository: {visibility: 'public'}
    })

    const res = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: publicEvent}),
      inputs: {
        name: 'public-with-links',
        path: 'release.txt',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '300',
        summary: 'with-links'
      },
      run: () => runUploadAction({createStore: () => store})
    })

    expect(res.exitCode).toBe(0)
    const url = res.outputs['artifact-url']!
    const summary = await fs.readFile(summaryFile, 'utf8')
    expect(summary).toContain('<td>public-with-links</td>')
    expect(summary).toContain(
      `<a href="${escapeHtml(url)}">Download</a> (expires in 5m)`
    )
    expect(summary).not.toContain('omitted')

    // with-links + s3 format renders s3:// URI
    await fs.writeFile(summaryFile, '', 'utf8')
    const s3Res = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: publicEvent}),
      inputs: {
        name: 's3-with-links',
        path: 'release.txt',
        'artifact-url-format': 's3',
        summary: 'with-links'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(s3Res.exitCode).toBe(0)
    const s3Summary = await fs.readFile(summaryFile, 'utf8')
    expect(s3Summary).toContain(`<td><code>${s3Res.outputs['artifact-url']}</code></td>`)
    expect(s3Summary).not.toContain('<a href=')
  })

  it('writes a summary table for merge respecting summary modes and repository visibility', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')
    await fs.writeFile(path.join(workspace, 'b.txt'), 'beta')

    const upA = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-a', path: 'a.txt', summary: 'off'},
      run: () => runUploadAction({createStore: () => store})
    })
    const upB = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-b', path: 'b.txt', summary: 'off'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(upA.exitCode).toBe(0)
    expect(upB.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    // Private repo + auto -> presigned link
    const privateEvent = await writeEventFile('event-merge-private.json', {
      repository: {visibility: 'private'}
    })
    const mergedPrivate = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: privateEvent}),
      inputs: {
        name: 'merged-private',
        pattern: 'pkg-*',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '300'
      },
      run: () => runMergeAction({createStore: () => store})
    })
    expect(mergedPrivate.exitCode).toBe(0)
    const digest = mergedPrivate.outputs['artifact-digest']!
    const url = mergedPrivate.outputs['artifact-url']!
    const privateSummary = await fs.readFile(summaryFile, 'utf8')
    expect(privateSummary).toContain('<td>merged-private</td>')
    expect(privateSummary).toContain(`<td><code>${digest}</code></td>`)
    expect(privateSummary).toContain(
      `<a href="${escapeHtml(url)}">Download</a> (expires in 5m)`
    )

    // Public repo + auto -> s3:// URI + omission note, while output stays presigned
    await fs.writeFile(summaryFile, '', 'utf8')
    const publicEvent = await writeEventFile('event-merge-public.json', {
      repository: {visibility: 'public'}
    })
    const mergedPublic = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({GITHUB_EVENT_PATH: publicEvent}),
      inputs: {
        name: 'merged-public',
        pattern: 'pkg-*',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '300'
      },
      run: () => runMergeAction({createStore: () => store})
    })
    expect(mergedPublic.exitCode).toBe(0)
    expect(mergedPublic.outputs['artifact-url']).toContain('https://signed.example/')
    const publicSummary = await fs.readFile(summaryFile, 'utf8')
    expect(publicSummary).toContain('<td>merged-public</td>')
    expect(publicSummary).toContain('<code>s3://summary-bucket/')
    expect(publicSummary).not.toContain('https://signed.example/')
    expect(publicSummary).toContain('repository is public')
    expect(publicSummary).toContain('summary: with-links')
    expect(mergedPublic.stdout).toContain('repository is public')
  })

  it('skips summary when summary is off or S3_ARTIFACT_SUMMARY is off, and respects input over env precedence', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')
    const publicEvent = await writeEventFile('event-precedence-public.json', {
      repository: {visibility: 'public'}
    })

    const uploadInputOff = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'skip-input', path: 'a.txt', summary: 'off'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(uploadInputOff.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const uploadEnvOff = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_SUMMARY: 'off'}),
      inputs: {name: 'skip-env', path: 'a.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(uploadEnvOff.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const mergeEnvOff = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_SUMMARY: 'OFF'}),
      inputs: {name: 'merged-skip-env', pattern: 'skip-env'},
      run: () => runMergeAction({createStore: () => store})
    })
    expect(mergeEnvOff.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    const mergeInputOff = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {
        name: 'merged-skip-input',
        pattern: 'skip-input',
        summary: 'off'
      },
      run: () => runMergeAction({createStore: () => store})
    })
    expect(mergeInputOff.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')

    // Input overrides S3_ARTIFACT_SUMMARY env (with case-insensitive trimmed input)
    const inputOverridesEnv = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({
        S3_ARTIFACT_SUMMARY: 'off',
        GITHUB_EVENT_PATH: publicEvent
      }),
      inputs: {
        name: 'override-links',
        path: 'a.txt',
        'artifact-url-format': 'presigned',
        summary: '  With-Links  '
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(inputOverridesEnv.exitCode).toBe(0)
    const overrideSummary = await fs.readFile(summaryFile, 'utf8')
    expect(overrideSummary).toContain('<td>override-links</td>')
    expect(overrideSummary).toContain('<a href="https://signed.example/')
  })

  it('rejects invalid summary values and treats whitespace env as unset (auto)', async () => {
    await fs.writeFile(path.join(workspace, 'a.txt'), 'alpha')

    for (const invalid of ['true', 'false', 'yes', 'full']) {
      expect(() => parseSummaryMode(invalid)).toThrow(/auto, metadata, with-links, off/)
    }

    const badUpload = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'bad-summary', path: 'a.txt', summary: 'true'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(badUpload.exitCode).not.toBe(0)
    expect(`${badUpload.stdout}\n${badUpload.stderr}`).toContain('summary')
    expect(`${badUpload.stdout}\n${badUpload.stderr}`).toContain('with-links')

    const badMerge = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_SUMMARY: 'false'}),
      inputs: {name: 'bad-merge-summary', pattern: '*'},
      run: () => runMergeAction({createStore: () => store})
    })
    expect(badMerge.exitCode).not.toBe(0)
    expect(`${badMerge.stdout}\n${badMerge.stderr}`).toContain('summary')
    expect(`${badMerge.stdout}\n${badMerge.stderr}`).toContain('metadata')

    const blankEnv = await runActionBoundary({
      cwd: workspace,
      env: baseEnv({S3_ARTIFACT_SUMMARY: '   '}),
      inputs: {name: 'blank-env', path: 'a.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(blankEnv.exitCode).toBe(0)
    expect(await fs.readFile(summaryFile, 'utf8')).toContain('<td>blank-env</td>')
  })

  it('detects repository visibility from GITHUB_EVENT_PATH and fails closed on missing or invalid data', async () => {
    expect(
      parseRepositoryVisibilityFromEventPayload({repository: {visibility: 'private'}})
    ).toBe('private')
    expect(
      parseRepositoryVisibilityFromEventPayload({repository: {visibility: 'INTERNAL'}})
    ).toBe('private')
    expect(
      parseRepositoryVisibilityFromEventPayload({repository: {visibility: 'public'}})
    ).toBe('public')
    expect(
      parseRepositoryVisibilityFromEventPayload({
        repository: {visibility: 'public', private: true}
      })
    ).toBe('public')
    expect(
      parseRepositoryVisibilityFromEventPayload({
        repository: {visibility: 'unrecognized', private: true}
      })
    ).toBe('unknown')
    expect(
      parseRepositoryVisibilityFromEventPayload({
        repository: {visibility: '', private: true}
      })
    ).toBe('unknown')
    expect(
      parseRepositoryVisibilityFromEventPayload({
        repository: {visibility: null, private: true}
      })
    ).toBe('private')
    expect(
      parseRepositoryVisibilityFromEventPayload({repository: {private: true}})
    ).toBe('private')
    expect(
      parseRepositoryVisibilityFromEventPayload({repository: {private: false}})
    ).toBe('public')
    expect(
      parseRepositoryVisibilityFromEventPayload({repository: {private: 'true'}})
    ).toBe('unknown')
    expect(parseRepositoryVisibilityFromEventPayload({repository: {}})).toBe('unknown')
    expect(parseRepositoryVisibilityFromEventPayload({})).toBe('unknown')
    expect(parseRepositoryVisibilityFromEventPayload(null)).toBe('unknown')
    expect(parseRepositoryVisibilityFromEventPayload([])).toBe('unknown')

    expect(await detectRepositoryVisibility({})).toBe('unknown')
    expect(await detectRepositoryVisibility({GITHUB_EVENT_PATH: '   '})).toBe('unknown')
    expect(
      await detectRepositoryVisibility({
        GITHUB_EVENT_PATH: path.join(workspace, 'does-not-exist.json')
      })
    ).toBe('unknown')

    const privatePath = await writeEventFile('detect-private.json', {
      repository: {visibility: 'private'}
    })
    expect(
      await detectRepositoryVisibility({GITHUB_EVENT_PATH: `  ${privatePath}  `})
    ).toBe('private')

    const invalidJsonPath = await writeEventFile('detect-invalid.json', 'not-json')
    expect(
      await detectRepositoryVisibility({GITHUB_EVENT_PATH: invalidJsonPath})
    ).toBe('unknown')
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
      inputs: {name: 'dl-target', path: 'a.txt', summary: 'off'},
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
          s3Uri: 's3://bucket/blob-1',
          presignedUrl: 'javascript:alert(1)',
          expiresInSeconds: 90
        }
      },
      'with-links',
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
          s3Uri: 's3://bucket/a&b<c>'
        }
      },
      'auto',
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
      inputs: {name: 'pkg-a', path: 'a.txt', summary: 'off'},
      run: () => runUploadAction({createStore: () => store})
    })
    const upB = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-b', path: 'b.txt', summary: 'off'},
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
      inputs: {name: 'pkg-a', path: 'a.txt', summary: 'off'},
      run: () => runUploadAction({createStore: () => store})
    })
    const upB = await runActionBoundary({
      cwd: workspace,
      env: baseEnv(),
      inputs: {name: 'pkg-b', path: 'b.txt', summary: 'off'},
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
