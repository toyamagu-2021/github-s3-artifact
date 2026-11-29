import * as core from '@actions/core'
import * as fs from 'node:fs/promises'

export type ArtifactSummaryUrl =
  | {
      readonly format: 's3'
      readonly url: string
    }
  | {
      readonly format: 'presigned'
      readonly url: string
      readonly expiresInSeconds: number
    }

export interface ArtifactSummaryEntry {
  readonly name: string
  readonly size: number
  readonly digestHex: string
  readonly artifactUrl: ArtifactSummaryUrl
}

const SIZE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const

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

function formatUrlCell(artifactUrl: ArtifactSummaryUrl): string {
  switch (artifactUrl.format) {
    case 's3':
      return `<code>${escapeHtml(artifactUrl.url)}</code>`
    case 'presigned': {
      const expiry = escapeHtml(formatDuration(artifactUrl.expiresInSeconds))
      if (isSafeHttpUrl(artifactUrl.url)) {
        return `<a href="${escapeHtml(artifactUrl.url)}">Download</a> (expires in ${expiry})`
      }
      return `<code>${escapeHtml(artifactUrl.url)}</code> (expires in ${expiry})`
    }
    default: {
      const _exhaustive: never = artifactUrl
      return _exhaustive
    }
  }
}

function resetStaleSummaryFilePathCache(targetPath: string): void {
  const summaryObj: object = core.summary
  if (
    '_filePath' in summaryObj &&
    Reflect.get(summaryObj, '_filePath') !== targetPath
  ) {
    Reflect.set(summaryObj, '_filePath', undefined)
  }
}

export async function writeArtifactSummary(
  entry: ArtifactSummaryEntry,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const summaryPath = env.GITHUB_STEP_SUMMARY?.trim()
  if (!summaryPath) {
    return
  }

  core.summary.emptyBuffer()
  try {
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
          formatUrlCell(entry.artifactUrl)
        ]
      ])

    if (process.env.GITHUB_STEP_SUMMARY === summaryPath) {
      resetStaleSummaryFilePathCache(summaryPath)
      await core.summary.write()
    } else {
      await fs.appendFile(summaryPath, core.summary.stringify(), 'utf8')
    }
  } finally {
    core.summary.emptyBuffer()
  }
}
