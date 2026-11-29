import * as core from '@actions/core'
import * as fs from 'node:fs/promises'
import {ArtifactValidationError} from './errors.js'

export const SUMMARY_MODES = ['auto', 'metadata', 'with-links', 'off'] as const
export type SummaryMode = (typeof SUMMARY_MODES)[number]

export type RepositoryVisibility = 'private' | 'public' | 'unknown'

export type ArtifactSummaryUrl =
  | {
      readonly format: 's3'
      readonly s3Uri: string
    }
  | {
      readonly format: 'presigned'
      readonly s3Uri: string
      readonly presignedUrl: string
      readonly expiresInSeconds: number
    }

export interface ArtifactSummaryEntry {
  readonly name: string
  readonly size: number
  readonly digestHex: string
  readonly artifactUrl: ArtifactSummaryUrl
}

const SIZE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseSummaryMode(raw: string | undefined): SummaryMode {
  if (raw === undefined) {
    return 'auto'
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === '') {
    return 'auto'
  }
  switch (normalized) {
    case 'auto':
    case 'metadata':
    case 'with-links':
    case 'off':
      return normalized
    default:
      throw new ArtifactValidationError(
        `Invalid 'summary': '${raw}'. Expected one of: ${SUMMARY_MODES.join(', ')}.`
      )
  }
}

export function parseRepositoryVisibilityFromEventPayload(
  payload: unknown
): RepositoryVisibility {
  if (!isRecord(payload)) {
    return 'unknown'
  }
  const repo = payload.repository
  if (!isRecord(repo)) {
    return 'unknown'
  }

  if (typeof repo.visibility === 'string') {
    const normalized = repo.visibility.trim().toLowerCase()
    if (normalized === 'private' || normalized === 'internal') {
      return 'private'
    }
    if (normalized === 'public') {
      return 'public'
    }
    return 'unknown'
  }

  if (repo.private === true) {
    return 'private'
  }
  if (repo.private === false) {
    return 'public'
  }
  return 'unknown'
}

export async function detectRepositoryVisibility(
  env: NodeJS.ProcessEnv = process.env
): Promise<RepositoryVisibility> {
  const eventPath = env.GITHUB_EVENT_PATH?.trim()
  if (!eventPath) {
    return 'unknown'
  }
  try {
    const raw = await fs.readFile(eventPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return parseRepositoryVisibilityFromEventPayload(parsed)
  } catch {
    return 'unknown'
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B'
  }
  if (bytes < 1024) {
    return `${bytes} B`
  }

  let scaled = bytes
  let unitIndex = 0
  while (scaled >= 1024 && unitIndex < SIZE_UNITS.length - 1) {
    scaled /= 1024
    unitIndex += 1
  }
  while (
    unitIndex < SIZE_UNITS.length - 1 &&
    Number(scaled.toFixed(2)) >= 1024
  ) {
    scaled /= 1024
    unitIndex += 1
  }
  const unit = SIZE_UNITS[unitIndex] ?? 'B'
  return `${scaled.toFixed(2)} ${unit} (${bytes.toLocaleString('en-US')} B)`
}

export function formatDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds))
  if (clamped === 0) {
    return '0s'
  }

  const units: ReadonlyArray<readonly [string, number]> = [
    ['d', 86400],
    ['h', 3600],
    ['m', 60],
    ['s', 1]
  ]

  let remaining = clamped
  const parts: string[] = []
  for (const [label, unitSeconds] of units) {
    if (remaining >= unitSeconds) {
      const count = Math.floor(remaining / unitSeconds)
      remaining -= count * unitSeconds
      parts.push(`${count}${label}`)
    }
  }
  return parts.join(' ')
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function formatS3UriCell(s3Uri: string): string {
  return `<code>${escapeHtml(s3Uri)}</code>`
}

function formatPresignedUrlCell(
  presignedUrl: string,
  expiresInSeconds: number
): string {
  const expiry = escapeHtml(formatDuration(expiresInSeconds))
  if (isSafeHttpUrl(presignedUrl)) {
    return `<a href="${escapeHtml(presignedUrl)}">Download</a> (expires in ${expiry})`
  }
  return `<code>${escapeHtml(presignedUrl)}</code> (expires in ${expiry})`
}

interface RenderedUrlCell {
  readonly urlCellHtml: string
  readonly noteHtml?: string
  readonly infoMessage?: string
}

async function resolveRenderedUrl(
  artifactUrl: ArtifactSummaryUrl,
  mode: Exclude<SummaryMode, 'off'>,
  env: NodeJS.ProcessEnv
): Promise<RenderedUrlCell> {
  switch (artifactUrl.format) {
    case 's3':
      return {urlCellHtml: formatS3UriCell(artifactUrl.s3Uri)}
    case 'presigned': {
      switch (mode) {
        case 'metadata':
          return {urlCellHtml: formatS3UriCell(artifactUrl.s3Uri)}
        case 'with-links':
          return {
            urlCellHtml: formatPresignedUrlCell(
              artifactUrl.presignedUrl,
              artifactUrl.expiresInSeconds
            )
          }
        case 'auto': {
          const visibility = await detectRepositoryVisibility(env)
          if (visibility === 'private') {
            return {
              urlCellHtml: formatPresignedUrlCell(
                artifactUrl.presignedUrl,
                artifactUrl.expiresInSeconds
              )
            }
          }
          const reason =
            visibility === 'public'
              ? 'repository is public'
              : 'repository visibility is unknown'
          return {
            urlCellHtml: formatS3UriCell(artifactUrl.s3Uri),
            noteHtml: `<p><em>Presigned download link omitted because ${escapeHtml(reason)}. Set <code>summary: with-links</code> to include it.</em></p>`,
            infoMessage: `Presigned download link omitted from Job Summary because ${reason}. Set 'summary: with-links' to include presigned links in the Job Summary.`
          }
        }
        default: {
          const _exhaustive: never = mode
          return _exhaustive
        }
      }
    }
    default: {
      const _exhaustive: never = artifactUrl
      return _exhaustive
    }
  }
}

export function toArtifactSummaryEntry(opts: {
  readonly name: string
  readonly size: number
  readonly digestHex: string
  readonly s3Uri: string
  readonly artifactUrl: string
  readonly artifactUrlFormat: 's3' | 'presigned'
  readonly presignExpiresSeconds: number
}): ArtifactSummaryEntry {
  return {
    name: opts.name,
    size: opts.size,
    digestHex: opts.digestHex,
    artifactUrl:
      opts.artifactUrlFormat === 'presigned'
        ? {
            format: 'presigned',
            s3Uri: opts.s3Uri,
            presignedUrl: opts.artifactUrl,
            expiresInSeconds: opts.presignExpiresSeconds
          }
        : {
            format: 's3',
            s3Uri: opts.s3Uri
          }
  }
}

export async function writeArtifactSummary(
  entry: ArtifactSummaryEntry,
  mode: SummaryMode = 'auto',
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (mode === 'off') {
    return
  }

  const summaryPath = env.GITHUB_STEP_SUMMARY?.trim()
  if (!summaryPath) {
    return
  }

  core.summary.emptyBuffer()
  try {
    const rendered = await resolveRenderedUrl(entry.artifactUrl, mode, env)
    core.summary
      .addHeading('S3 Artifact', 3)
      .addTable([
        [
          {data: 'Artifact', header: true},
          {data: 'Size', header: true},
          {data: 'SHA-256 Digest', header: true},
          {data: 'URL', header: true}
        ],
        [
          escapeHtml(entry.name),
          escapeHtml(formatByteSize(entry.size)),
          `<code>${escapeHtml(entry.digestHex)}</code>`,
          rendered.urlCellHtml
        ]
      ])
    if (rendered.noteHtml) {
      core.summary.addRaw(rendered.noteHtml, true)
    }
    await fs.appendFile(summaryPath, core.summary.stringify(), 'utf8')
    if (rendered.infoMessage) {
      core.info(rendered.infoMessage)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    core.warning(`Failed to write artifact job summary: ${message}`)
  } finally {
    core.summary.emptyBuffer()
  }
}
