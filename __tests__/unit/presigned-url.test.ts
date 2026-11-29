import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {runActionBoundary} from '../helpers/action-harness.js'
import {parseBucketName, type S3BackendConfig} from '../../src/shared/types.js'
import {InMemoryArtifactStore} from '../../src/storage/memory-store.js'
import {S3ArtifactStore} from '../../src/storage/s3-store.js'
import {runDownloadAction} from '../../src/download/action.js'
import {runMergeAction} from '../../src/merge/action.js'
import {runUploadAction} from '../../src/upload/action.js'

describe('presigned artifact-url', () => {
  let workspace: string
  let store: InMemoryArtifactStore

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 's3-art-presign-'))
    store = new InMemoryArtifactStore(parseBucketName('presign-bucket'), 'ci')
    store.presignGetObject = (blobKey: string) =>
      Promise.resolve(`https://signed.example/${blobKey}?X-Amz-Expires=120`)
  })

  afterEach(async () => {
    await fs.rm(workspace, {recursive: true, force: true})
  })

  const env = () => ({
    S3_ARTIFACT_BUCKET: 'presign-bucket',
    S3_ARTIFACT_KEY_PREFIX: 'ci',
    GITHUB_WORKSPACE: workspace,
    GITHUB_REPOSITORY: 'org/app',
    GITHUB_RUN_ID: '500',
    GITHUB_RUN_ATTEMPT: '1'
  })

  it('keeps s3:// unless artifact-url-format is presigned', async () => {
    await fs.writeFile(path.join(workspace, 'app.txt'), 'hello')
    const plain = await runActionBoundary({
      cwd: workspace,
      env: env(),
      inputs: {name: 'plain', path: 'app.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(plain.exitCode).toBe(0)
    expect(plain.outputs['artifact-url']).toMatch(/^s3:\/\/presign-bucket\//)

    await fs.writeFile(path.join(workspace, 'app2.txt'), 'hello')
    const signed = await runActionBoundary({
      cwd: workspace,
      env: env(),
      inputs: {
        name: 'signed',
        path: 'app2.txt',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '120'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(signed.exitCode).toBe(0)
    expect(signed.outputs['artifact-url']).toMatch(
      /^https:\/\/signed\.example\/ci\/org\/app\/runs\/500\/blobs\/\d+\?X-Amz-Expires=120$/
    )
  })

  it('rejects an unknown format and an out-of-range expiry', async () => {
    await fs.writeFile(path.join(workspace, 'app.txt'), 'hello')
    const format = await runActionBoundary({
      cwd: workspace,
      env: env(),
      inputs: {name: 'bad-format', path: 'app.txt', 'artifact-url-format': 'https'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(format.exitCode).not.toBe(0)
    expect(`${format.stdout}\n${format.stderr}`).toContain('artifact-url-format')

    const expiry = await runActionBoundary({
      cwd: workspace,
      env: {...env(), S3_ARTIFACT_PRESIGN_EXPIRES_SECONDS: '0'},
      inputs: {name: 'bad-expiry', path: 'app.txt', 'artifact-url-format': 'presigned'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(expiry.exitCode).not.toBe(0)
    expect(`${expiry.stdout}\n${expiry.stderr}`).toContain('presign-expires-seconds')
  })

  it('honors env fallbacks and treats empty env vars as unset', async () => {
    await fs.writeFile(path.join(workspace, 'env.txt'), 'hello')
    let capturedExpires: number | undefined
    store.presignGetObject = (blobKey: string, expiresInSeconds: number) => {
      capturedExpires = expiresInSeconds
      return Promise.resolve(
        `https://signed.example/${blobKey}?X-Amz-Expires=${expiresInSeconds}`
      )
    }

    const fromEnv = await runActionBoundary({
      cwd: workspace,
      env: {
        ...env(),
        S3_ARTIFACT_URL_FORMAT: ' presigned ',
        S3_ARTIFACT_PRESIGN_EXPIRES_SECONDS: ' 300 '
      },
      inputs: {name: 'env-signed', path: 'env.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(fromEnv.exitCode).toBe(0)
    expect(capturedExpires).toBe(300)
    expect(fromEnv.outputs['artifact-url']).toMatch(
      /^https:\/\/signed\.example\/ci\/org\/app\/runs\/500\/blobs\/\d+\?X-Amz-Expires=300$/
    )

    const emptyEnv = await runActionBoundary({
      cwd: workspace,
      env: {
        ...env(),
        S3_ARTIFACT_URL_FORMAT: '',
        S3_ARTIFACT_PRESIGN_EXPIRES_SECONDS: '   '
      },
      inputs: {name: 'empty-env', path: 'env.txt'},
      run: () => runUploadAction({createStore: () => store})
    })
    expect(emptyEnv.exitCode).toBe(0)
    expect(emptyEnv.outputs['artifact-url']).toMatch(/^s3:\/\/presign-bucket\//)
  })

  it('signs upload and merge URLs with dedicated presign credentials from inputs or env and masks only secrets', async () => {
    await fs.writeFile(path.join(workspace, 'signed.txt'), 'payload')

    const makeSigningStore = (config: S3BackendConfig) => {
      const s3Signer = new S3ArtifactStore(config)
      store.presignGetObject = (blobKey: string, expiresInSeconds: number) =>
        s3Signer.presignGetObject(blobKey, expiresInSeconds)
      return store
    }

    const baseS3Env = {
      ...env(),
      S3_ARTIFACT_ENDPOINT: 'https://s3.example.test',
      S3_ARTIFACT_REGION: 'us-east-1',
      S3_ARTIFACT_FORCE_PATH_STYLE: 'true'
    }

    const uploadWithInputs = await runActionBoundary({
      cwd: workspace,
      env: baseS3Env,
      inputs: {
        name: 'upload-input-key',
        path: 'signed.txt',
        'access-key-id': 'AKIA_UPLOAD_KEY',
        'secret-access-key': 'UPLOAD_SECRET',
        'artifact-url-format': 'presigned',
        'presign-expires-seconds': '180',
        'presign-access-key-id': 'AKIA_PRESIGN_INPUT',
        'presign-secret-access-key': 'PRESIGN_INPUT_SECRET',
        'presign-session-token': 'PRESIGN_INPUT_TOKEN'
      },
      run: () => runUploadAction({createStore: makeSigningStore})
    })
    expect(uploadWithInputs.exitCode).toBe(0)
    const inputUrl = new URL(uploadWithInputs.outputs['artifact-url']!)
    expect(inputUrl.searchParams.get('X-Amz-Credential')).toMatch(
      /^AKIA_PRESIGN_INPUT\//
    )
    expect(inputUrl.searchParams.get('X-Amz-Credential')).not.toContain(
      'AKIA_UPLOAD_KEY'
    )
    expect(inputUrl.searchParams.get('X-Amz-Security-Token')).toBe(
      'PRESIGN_INPUT_TOKEN'
    )
    expect(uploadWithInputs.maskedSecrets).toContain('PRESIGN_INPUT_SECRET')
    expect(uploadWithInputs.maskedSecrets).toContain('PRESIGN_INPUT_TOKEN')
    expect(uploadWithInputs.maskedSecrets).not.toContain('AKIA_PRESIGN_INPUT')

    const uploadWithEnv = await runActionBoundary({
      cwd: workspace,
      env: {
        ...baseS3Env,
        S3_ARTIFACT_URL_FORMAT: 'presigned',
        S3_ARTIFACT_PRESIGN_ACCESS_KEY_ID: 'AKIA_PRESIGN_ENV',
        S3_ARTIFACT_PRESIGN_SECRET_ACCESS_KEY: 'PRESIGN_ENV_SECRET'
      },
      inputs: {
        name: 'upload-env-key',
        path: 'signed.txt',
        'access-key-id': 'AKIA_UPLOAD_KEY',
        'secret-access-key': 'UPLOAD_SECRET'
      },
      run: () => runUploadAction({createStore: makeSigningStore})
    })
    expect(uploadWithEnv.exitCode).toBe(0)
    const envUrl = new URL(uploadWithEnv.outputs['artifact-url']!)
    expect(envUrl.searchParams.get('X-Amz-Credential')).toMatch(
      /^AKIA_PRESIGN_ENV\//
    )
    expect(envUrl.searchParams.get('X-Amz-Security-Token')).toBeNull()
    expect(uploadWithEnv.maskedSecrets).toContain('PRESIGN_ENV_SECRET')
    expect(uploadWithEnv.maskedSecrets).not.toContain('AKIA_PRESIGN_ENV')

    const uploadFallback = await runActionBoundary({
      cwd: workspace,
      env: baseS3Env,
      inputs: {
        name: 'upload-fallback-key',
        path: 'signed.txt',
        'access-key-id': 'AKIA_UPLOAD_KEY',
        'secret-access-key': 'UPLOAD_SECRET',
        'artifact-url-format': 'presigned'
      },
      run: () => runUploadAction({createStore: makeSigningStore})
    })
    expect(uploadFallback.exitCode).toBe(0)
    const fallbackUrl = new URL(uploadFallback.outputs['artifact-url']!)
    expect(fallbackUrl.searchParams.get('X-Amz-Credential')).toMatch(
      /^AKIA_UPLOAD_KEY\//
    )

    const mergeWithInputs = await runActionBoundary({
      cwd: workspace,
      env: baseS3Env,
      inputs: {
        name: 'merged-presign',
        pattern: 'upload-input-key',
        'access-key-id': 'AKIA_UPLOAD_KEY',
        'secret-access-key': 'UPLOAD_SECRET',
        'artifact-url-format': 'presigned',
        'presign-access-key-id': 'AKIA_MERGE_PRESIGN',
        'presign-secret-access-key': 'MERGE_PRESIGN_SECRET'
      },
      run: () => runMergeAction({createStore: makeSigningStore})
    })
    expect(mergeWithInputs.exitCode).toBe(0)
    const mergeUrl = new URL(mergeWithInputs.outputs['artifact-url']!)
    expect(mergeUrl.searchParams.get('X-Amz-Credential')).toMatch(
      /^AKIA_MERGE_PRESIGN\//
    )
    expect(mergeWithInputs.maskedSecrets).toContain('MERGE_PRESIGN_SECRET')
    expect(mergeWithInputs.maskedSecrets).not.toContain('AKIA_MERGE_PRESIGN')
  })

  it('fails upload and merge when presign credentials are incomplete', async () => {
    await fs.writeFile(path.join(workspace, 'partial.txt'), 'payload')

    const missingSecret = await runActionBoundary({
      cwd: workspace,
      env: env(),
      inputs: {
        name: 'missing-secret',
        path: 'partial.txt',
        'presign-access-key-id': 'AKIA_ONLY'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(missingSecret.exitCode).not.toBe(0)
    expect(`${missingSecret.stdout}\n${missingSecret.stderr}`).toContain(
      'presign-secret-access-key'
    )

    const tokenOnly = await runActionBoundary({
      cwd: workspace,
      env: env(),
      inputs: {
        name: 'token-only',
        pattern: '*',
        'presign-session-token': 'TOKEN_ONLY'
      },
      run: () => runMergeAction({createStore: () => store})
    })
    expect(tokenOnly.exitCode).not.toBe(0)
    expect(`${tokenOnly.stdout}\n${tokenOnly.stderr}`).toContain(
      'presign-session-token'
    )
  })

  it('isolates presign input overrides from env vars, ignores S3_ARTIFACT_PRESIGN_* in download, and masks secrets before early validation throws', async () => {
    await fs.writeFile(path.join(workspace, 'atomic.txt'), 'payload')

    const makeSigningStore = (config: S3BackendConfig) => {
      const s3Signer = new S3ArtifactStore(config)
      store.presignGetObject = (blobKey: string, expiresInSeconds: number) =>
        s3Signer.presignGetObject(blobKey, expiresInSeconds)
      return store
    }

    const baseS3Env = {
      ...env(),
      S3_ARTIFACT_ENDPOINT: 'https://s3.example.test',
      S3_ARTIFACT_REGION: 'us-east-1',
      S3_ARTIFACT_FORCE_PATH_STYLE: 'true'
    }

    // Finding 1a: static presign inputs must NOT inherit env S3_ARTIFACT_PRESIGN_SESSION_TOKEN.
    const staticOverride = await runActionBoundary({
      cwd: workspace,
      env: {
        ...baseS3Env,
        S3_ARTIFACT_PRESIGN_ACCESS_KEY_ID: 'ASIA_ENV_TEMP',
        S3_ARTIFACT_PRESIGN_SECRET_ACCESS_KEY: 'ENV_TEMP_SECRET',
        S3_ARTIFACT_PRESIGN_SESSION_TOKEN: 'ENV_TEMP_TOKEN'
      },
      inputs: {
        name: 'atomic-static',
        path: 'atomic.txt',
        'artifact-url-format': 'presigned',
        'presign-access-key-id': 'AKIA_STATIC_INPUT',
        'presign-secret-access-key': 'STATIC_INPUT_SECRET'
      },
      run: () => runUploadAction({createStore: makeSigningStore})
    })
    expect(staticOverride.exitCode).toBe(0)
    const staticUrl = new URL(staticOverride.outputs['artifact-url']!)
    expect(staticUrl.searchParams.get('X-Amz-Credential')).toMatch(
      /^AKIA_STATIC_INPUT\//
    )
    expect(staticUrl.searchParams.get('X-Amz-Security-Token')).toBeNull()

    // Finding 1b: partial presign input must fail instead of splicing with env secret.
    const partialOverride = await runActionBoundary({
      cwd: workspace,
      env: {
        ...baseS3Env,
        S3_ARTIFACT_PRESIGN_ACCESS_KEY_ID: 'AKIA_ENV',
        S3_ARTIFACT_PRESIGN_SECRET_ACCESS_KEY: 'ENV_SECRET'
      },
      inputs: {
        name: 'atomic-partial',
        path: 'atomic.txt',
        'artifact-url-format': 'presigned',
        'presign-access-key-id': 'AKIA_INPUT_ONLY'
      },
      run: () => runUploadAction({createStore: makeSigningStore})
    })
    expect(partialOverride.exitCode).not.toBe(0)
    expect(`${partialOverride.stdout}\n${partialOverride.stderr}`).toContain(
      'presign-secret-access-key'
    )

    // Finding 2: download ignores partial S3_ARTIFACT_PRESIGN_* env vars completely.
    const outDir = path.join(workspace, 'dl-out')
    let capturedDownloadConfig: S3BackendConfig | undefined
    const dl = await runActionBoundary({
      cwd: workspace,
      env: {
        ...baseS3Env,
        S3_ARTIFACT_PRESIGN_ACCESS_KEY_ID: 'AKIA_PARTIAL_WORKFLOW_ENV'
      },
      inputs: {
        name: 'atomic-static',
        path: outDir
      },
      run: () =>
        runDownloadAction({
          createStore: config => {
            capturedDownloadConfig = config
            return store
          }
        })
    })
    expect(dl.exitCode).toBe(0)
    expect(capturedDownloadConfig?.presignCredentials).toBeUndefined()
    expect(await fs.readFile(path.join(outDir, 'atomic.txt'), 'utf8')).toBe('payload')

    // Finding 3: secrets are masked even when early validation throws before parseS3BackendConfig.
    const uploadEarlyFail = await runActionBoundary({
      cwd: workspace,
      env: {
        ...env(),
        S3_ARTIFACT_PRESIGN_SECRET_ACCESS_KEY: 'ENV_PRESIGN_SECRET_FAIL',
        S3_ARTIFACT_PRESIGN_SESSION_TOKEN: 'ENV_PRESIGN_TOKEN_FAIL'
      },
      inputs: {
        name: 'early-fail',
        path: 'atomic.txt',
        'presign-expires-seconds': '0',
        'access-key-id': 'AKIA_UPLOAD_EARLY',
        'secret-access-key': 'UPLOAD_SECRET_FAIL',
        'session-token': 'UPLOAD_TOKEN_FAIL',
        'presign-access-key-id': 'AKIA_PRESIGN_EARLY',
        'presign-secret-access-key': 'INPUT_PRESIGN_SECRET_FAIL',
        'presign-session-token': 'INPUT_PRESIGN_TOKEN_FAIL'
      },
      run: () => runUploadAction({createStore: () => store})
    })
    expect(uploadEarlyFail.exitCode).not.toBe(0)
    expect(uploadEarlyFail.maskedSecrets).toContain('UPLOAD_SECRET_FAIL')
    expect(uploadEarlyFail.maskedSecrets).toContain('UPLOAD_TOKEN_FAIL')
    expect(uploadEarlyFail.maskedSecrets).toContain('INPUT_PRESIGN_SECRET_FAIL')
    expect(uploadEarlyFail.maskedSecrets).toContain('INPUT_PRESIGN_TOKEN_FAIL')
    expect(uploadEarlyFail.maskedSecrets).toContain('ENV_PRESIGN_SECRET_FAIL')
    expect(uploadEarlyFail.maskedSecrets).toContain('ENV_PRESIGN_TOKEN_FAIL')
    expect(uploadEarlyFail.maskedSecrets).not.toContain('AKIA_UPLOAD_EARLY')
    expect(uploadEarlyFail.maskedSecrets).not.toContain('AKIA_PRESIGN_EARLY')

    const mergeEarlyFail = await runActionBoundary({
      cwd: workspace,
      env: env(),
      inputs: {
        name: 'merge-early-fail',
        pattern: '*',
        'presign-expires-seconds': '0',
        'secret-access-key': 'MERGE_UPLOAD_SECRET_FAIL',
        'presign-secret-access-key': 'MERGE_PRESIGN_SECRET_FAIL',
        'presign-session-token': 'MERGE_PRESIGN_TOKEN_FAIL'
      },
      run: () => runMergeAction({createStore: () => store})
    })
    expect(mergeEarlyFail.exitCode).not.toBe(0)
    expect(mergeEarlyFail.maskedSecrets).toContain('MERGE_UPLOAD_SECRET_FAIL')
    expect(mergeEarlyFail.maskedSecrets).toContain('MERGE_PRESIGN_SECRET_FAIL')
    expect(mergeEarlyFail.maskedSecrets).toContain('MERGE_PRESIGN_TOKEN_FAIL')

    const downloadEarlyFail = await runActionBoundary({
      cwd: workspace,
      env: env(),
      inputs: {
        name: 'a',
        'artifact-ids': '123',
        'access-key-id': 'AKIA_DL_EARLY',
        'secret-access-key': 'DL_SECRET_FAIL',
        'session-token': 'DL_TOKEN_FAIL'
      },
      run: () => runDownloadAction({createStore: () => store})
    })
    expect(downloadEarlyFail.exitCode).not.toBe(0)
    expect(downloadEarlyFail.maskedSecrets).toContain('DL_SECRET_FAIL')
    expect(downloadEarlyFail.maskedSecrets).toContain('DL_TOKEN_FAIL')
    expect(downloadEarlyFail.maskedSecrets).not.toContain('AKIA_DL_EARLY')
  })
})
