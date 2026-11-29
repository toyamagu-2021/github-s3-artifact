# S3 Artifact GitHub Action

Drop-in replacement for `actions/upload-artifact@v7` and `actions/download-artifact@v8` backed by AWS S3 or S3-compatible object storage (Cloudflare R2, MinIO, Google Cloud Storage, Tigris, Ceph RGW, LocalStack).

Subdirectory actions are `upload/`, `download/`, and `merge/`. Upload writes no temporary zip on disk. Download checks Zip-Slip and SHA-256. `merge/` combines artifacts from the same run, matching `actions/upload-artifact/merge`.

## GitHub Marketplace

The Marketplace listing uses the repository-root action. Select the operation with the required `action` input (`upload`, `download`, or `merge`). Existing subdirectory references (`toyamagu-2021/github-s3-artifact/upload@v0`, `.../download@v0`, and `.../merge@v0`) stay supported and remain the drop-in form in the examples below.

```yaml
- uses: toyamagu-2021/github-s3-artifact@v0
  with:
    action: upload
    name: build-dist
    path: dist/**
```

`with:` inputs and outputs match the corresponding subdirectory action. `path` is required when `action` is `upload`. Inputs that do not apply to the chosen `action` are ignored.

### Publishing a release to the Marketplace

This repository does not publish automatically. When you are ready:

1. Accept the [GitHub Marketplace Developer Agreement](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace) on the account that owns the repository (the checkbox is disabled until that is done).
2. Create a GitHub Release and check **Publish this Action to the GitHub Marketplace**.
3. Choose a primary category (and optionally a secondary category). Two-factor authentication is required to publish.

## Quick Migration from GitHub Artifacts

Configure S3 connection settings once in workflow `env:`, authenticate via AWS OIDC (`aws-actions/configure-aws-credentials`), and swap the `uses:` references while keeping existing `with:` inputs intact.

```yaml
name: Build and Test
on: [push]

permissions:
  id-token: write
  contents: read

env:
  S3_ARTIFACT_BUCKET: my-org-ci-artifacts
  S3_ARTIFACT_KEY_PREFIX: github-actions

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: aws-actions/configure-aws-credentials@45666896f5d8e0f10ae255413f3a4cdd03bdc8f5 # v6.3.1
        with:
          role-to-assume: arn:aws:iam::123456789012:role/github-actions-artifacts
          aws-region: ap-northeast-1

      - run: npm ci && npm run build

      - id: up
        uses: toyamagu-2021/github-s3-artifact/upload@v0
        with:
          name: build-dist
          path: |
            dist/**
            !dist/**/*.map
          retention-days: 7

  test:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - uses: aws-actions/configure-aws-credentials@45666896f5d8e0f10ae255413f3a4cdd03bdc8f5 # v6.3.1
        with:
          role-to-assume: arn:aws:iam::123456789012:role/github-actions-artifacts
          aws-region: ap-northeast-1

      - uses: toyamagu-2021/github-s3-artifact/download@v0
        with:
          name: build-dist
          path: ./dist
```

## Storage Layout & Concurrency Model

Artifacts are stored per repository and workflow run without a shared mutable index:

```text
s3://<bucket>/<key-prefix>/
└── <owner>/<repo>/runs/<run_id>/
    ├── blobs/
    │   └── <artifact_id>                     # .zip stream or raw file (archive: false)
    └── manifests/
        └── <url_encoded_artifact_name>.json  # metadata, sha256 digest, expiresAt, runAttempt
```

- **Crash safety**: Blob streams are uploaded first; the manifest JSON is written last with conditional `If-None-Match: *` (`overwrite: false`, same `runAttempt`) or `If-Match: <etag>` (`overwrite: true` or re-run with higher `runAttempt`). Incomplete uploads never surface to `download`.
- **Re-run failed jobs**: Attempt 2 can re-upload its own artifact with `overwrite: false` while attempt 1 artifacts remain readable under the same `<run_id>`.

## Using with AWS

Apply [`examples/terraform`](examples/terraform/README.md) in the account that will store artifacts. The sample creates the bucket and the OIDC role. It does not run from GitHub Actions: the first apply uses credentials you already have, because the role does not exist yet.

The example region is `ap-northeast-1`. `aws_region` has no default in the module. Encryption is SSE-S3 (`AES256`), not KMS. A monthly cost budget is optional and off by default; the runbook recommends `$5` once the stack is up. A required reviewer on the GitHub Environment is optional and, on a solo account, only confirms the dispatch.

Pin `aws-actions/configure-aws-credentials` to a commit. Unless you configure [dedicated presigning credentials](#dedicated-presigning-credentials), the role session must be at least as long as `presign-expires-seconds` because a presigned URL dies when the session dies. Repositories created after 15 July 2026, including this one, use immutable OIDC subjects (`repo:OWNER@OWNER_ID/REPO@REPO_ID:...`). Read `sub_claim_prefix` from the repository OIDC customization API before writing the trust policy. AWS STS only maps a subset of GitHub claims. The sample does not condition on `workflow_ref` or `event_name`, because those keys never match. A pull request is rejected by `ref` (`refs/heads/main`), `sub` (`:environment:aws-e2e`), and the environment branch policy.

Do not add a bucket policy that requires the `s3:x-amz-server-side-encryption` request header. This action does not send one. Bucket default encryption still applies.

## AWS OIDC Minimal IAM Policy

Attach the following policy to the IAM role assumed by `aws-actions/configure-aws-credentials`. It is the policy `examples/terraform` creates. Scope the ARNs to `<key-prefix>/<owner>/<repo>/`, not the whole bucket. Blob upload uses multipart, so `s3:PutObject` covers `CreateMultipartUpload`, `UploadPart`, and `CompleteMultipartUpload`, and `s3:AbortMultipartUpload` covers the failure path (`leavePartsOnError: false`).

`s3:PutObject` is allowed only when the object has no tags or the only tag key is `s3-artifact-retention-days`. An unconditional `s3:PutObject` statement would bypass that limit. Omit `s3:PutObjectTagging` only if you accept the action's warning and a retry without the retention tag.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListRepoManifests",
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::my-org-ci-artifacts",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["github-actions/my-org/my-repo/*"]
        }
      }
    },
    {
      "Sid": "ReadDeleteAndAbort",
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload"
      ],
      "Resource": "arn:aws:s3:::my-org-ci-artifacts/github-actions/my-org/my-repo/*"
    },
    {
      "Sid": "WriteWithRetentionTagOnly",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:PutObjectTagging"],
      "Resource": "arn:aws:s3:::my-org-ci-artifacts/github-actions/my-org/my-repo/*",
      "Condition": {
        "ForAllValues:StringEquals": {
          "s3:RequestObjectTagKeys": ["s3-artifact-retention-days"]
        }
      }
    }
  ]
}
```

## Dedicated Presigning Credentials

By default, `artifact-url-format: presigned` signs URLs using the same credentials used to upload the artifact. When uploads authenticate via short-lived OIDC/STS sessions, any presigned URL expires as soon as that temporary session ends, even if `presign-expires-seconds` is set higher (up to 7 days).

You can supply dedicated signing credentials via `presign-access-key-id`, `presign-secret-access-key`, and optionally `presign-session-token` (or the `S3_ARTIFACT_PRESIGN_ACCESS_KEY_ID`, `S3_ARTIFACT_PRESIGN_SECRET_ACCESS_KEY`, and `S3_ARTIFACT_PRESIGN_SESSION_TOKEN` environment variables) on `upload` and `merge`. When omitted, signing falls back to the upload credentials with no behavior change.

Using a dedicated signing key gives two operational benefits:

- **Decoupled URL lifetime**: Generate presigned links that outlive the CI job's OIDC session (up to S3's 7-day maximum).
- **Independent revocation and rotation**: Disable or rotate the presigning key to immediately invalidate previously issued download links without interrupting CI uploads or downloads.

Restrict the dedicated signing principal's IAM policy to `s3:GetObject` only:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "PresignArtifactDownloadsOnly",
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::my-org-ci-artifacts/github-actions/my-org/my-repo/*"
    }
  ]
}
```

> [!WARNING]
> **Do not store `presign-access-key-id` as a GitHub Secret.** GitHub Actions automatically masks every secret value as `***` in logs and step outputs. Because AWS Signature Version 4 embeds the access key ID in the `X-Amz-Credential` query parameter, storing the key ID as a secret corrupts the emitted `artifact-url` (`X-Amz-Credential=***%2F...`). Store `presign-access-key-id` as a repository or environment variable (`vars.*`), and store only `presign-secret-access-key` (and `presign-session-token`, if used) as GitHub Secrets (`secrets.*`). The action automatically masks `presign-secret-access-key` and `presign-session-token` via `core.setSecret` and intentionally does not mask `presign-access-key-id`.

```yaml
- id: up
  uses: toyamagu-2021/github-s3-artifact/upload@v0
  with:
    name: build-dist
    path: dist/**
    artifact-url-format: presigned
    presign-expires-seconds: 86400
    presign-access-key-id: ${{ vars.S3_PRESIGN_ACCESS_KEY_ID }}
    presign-secret-access-key: ${{ secrets.S3_PRESIGN_SECRET_ACCESS_KEY }}
```

## Job Summary

After a successful `upload` or `merge`, the action appends a table to the GitHub Actions Job Summary (`GITHUB_STEP_SUMMARY`) with the artifact name, size, SHA-256 digest, and URL. Set the `summary` input (or the `S3_ARTIFACT_SUMMARY` environment variable, default `'auto'`) to choose how URLs appear:

| Mode | Behavior |
|---|---|
| `auto` *(default)* | Writes the summary table. When `artifact-url-format` is `presigned`, renders a clickable **Download** link with expiry only when the repository is confirmed `private` or `internal`. On `public` or unknown repositories, shows the `s3://` URI, adds a note explaining how to set `summary: with-links`, and logs the same message with `core.info`. |
| `metadata` | Writes the summary table with the `s3://` URI. Never renders presigned download links, regardless of repository visibility or `artifact-url-format`. |
| `with-links` | Writes the summary table and renders clickable presigned download links even on `public` or unknown repositories when `artifact-url-format` is `presigned`. Renders the `s3://` URI when `artifact-url-format` is `s3`. |
| `off` | Writes nothing to the Job Summary. |

- For `summary: auto`, the action reads repository visibility from the GitHub event payload JSON at `GITHUB_EVENT_PATH` (`repository.visibility`, falling back to `repository.private`) with no GitHub API calls and no `GITHUB_TOKEN`. If the file is missing, unreadable, invalid JSON, or lacks visibility fields, the action treats visibility as unknown and omits presigned links.
- `summary` does not change `outputs.artifact-url`. When `artifact-url-format` is `presigned`, `outputs.artifact-url` still emits the signed URL so downstream steps can read it while `summary: metadata` keeps bearer links out of the Job Summary.
- When `GITHUB_STEP_SUMMARY` is unset (for example during local runs) or `upload` exits early with zero matched files (`if-no-files-found: warn` or `ignore`), the action writes no summary. `download` does not write to the Job Summary.

To keep presigned URLs out of the Job Summary while still emitting `outputs.artifact-url`, set `summary: metadata`:

```yaml
- uses: toyamagu-2021/github-s3-artifact/upload@v0
  with:
    name: build-dist
    path: dist/**
    artifact-url-format: presigned
    summary: metadata
```

> [!WARNING]
> **Presigned URLs in Job Summaries are publicly accessible on public repositories.** A presigned S3 URL acts as a bearer token that grants unauthenticated download access to anyone who has the URL until it expires. `summary: auto` omits presigned links on public or unknown repositories. Set `summary: with-links` on a public repository only when public download access is intended, and do not echo `outputs.artifact-url` into public logs.

## S3-Compatible Provider Examples

### Cloudflare R2

R2 does not support S3 object tagging; `retention-days` still records `expiresAt` in the manifest (so expired artifacts are hidden from `download`) and falls back with a warning when tagging returns `NotImplemented`. Configure R2 bucket lifecycle rules on the prefix for physical deletion.

```yaml
env:
  S3_ARTIFACT_BUCKET: ci-artifacts
  S3_ARTIFACT_ENDPOINT: https://<ACCOUNT_ID>.r2.cloudflarestorage.com
  S3_ARTIFACT_REGION: auto
  AWS_ACCESS_KEY_ID: ${{ secrets.R2_ACCESS_KEY_ID }}
  AWS_SECRET_ACCESS_KEY: ${{ secrets.R2_SECRET_ACCESS_KEY }}
```

### MinIO / LocalStack

```yaml
env:
  S3_ARTIFACT_BUCKET: ci-artifacts
  S3_ARTIFACT_ENDPOINT: http://127.0.0.1:9000
  S3_ARTIFACT_REGION: us-east-1
  S3_ARTIFACT_FORCE_PATH_STYLE: 'true'
  AWS_ACCESS_KEY_ID: ${{ secrets.MINIO_ACCESS_KEY }}
  AWS_SECRET_ACCESS_KEY: ${{ secrets.MINIO_SECRET_KEY }}
```

## S3 Lifecycle Retention Rules

When `retention-days` is set (for example `retention-days: 7`), both blob and manifest objects are tagged with `s3-artifact-retention-days=<N>` and `expiresAt` is enforced at read time. Match object tags (or a fallback prefix rule for untagged runs) in your S3 Lifecycle configuration:

```json
{
  "Rules": [
    {
      "ID": "expire-7d-artifacts",
      "Status": "Enabled",
      "Filter": {
        "And": {
          "Prefix": "github-actions/",
          "Tags": [
            { "Key": "s3-artifact-retention-days", "Value": "7" }
          ]
        }
      },
      "Expiration": { "Days": 7 }
    },
    {
      "ID": "abort-incomplete-multipart-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "github-actions/" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 }
    }
  ]
}
```

## Inputs & Outputs Reference

### Upload (`upload/action.yml`)

| Input | Default | Description |
|---|---|---|
| `name` | `'artifact'` | Artifact name (ignored when `archive: false`; file basename is used instead) |
| `path` | *(required)* | File, directory, multiline glob patterns, and `!` exclusions |
| `if-no-files-found` | `'warn'` | Behavior when zero files match: `warn`, `error`, or `ignore` |
| `retention-days` | *(unset)* | Retention days (`expiresAt` in manifest + `s3-artifact-retention-days` tag); capped by `GITHUB_RETENTION_DAYS` |
| `compression-level` | `'6'` | Zlib level `0`–`9` |
| `overwrite` | `'false'` | Replace existing artifact with matching name |
| `include-hidden-files` | `'false'` | Include dotfiles and dot-directories |
| `archive` | `'true'` | Zip files when `true` (preserving execute bits on Linux/macOS); upload a single raw file when `false` (permissions not preserved) |
| `bucket` | `$S3_ARTIFACT_BUCKET` | Target S3 bucket (required via input or env) |
| `key-prefix` | `$S3_ARTIFACT_KEY_PREFIX` | Optional object key prefix |
| `region` | `$S3_ARTIFACT_REGION`, `$AWS_REGION`, `$AWS_DEFAULT_REGION` | S3 region (`auto` when `endpoint` is set, otherwise `us-east-1`) |
| `endpoint` | `$S3_ARTIFACT_ENDPOINT`, `$AWS_ENDPOINT_URL_S3`, `$AWS_ENDPOINT_URL` | Custom S3 endpoint URL |
| `force-path-style` | `$S3_ARTIFACT_FORCE_PATH_STYLE` (`'false'`) | Force path-style S3 URLs |
| `access-key-id` | *(AWS env / OIDC)* | Explicit AWS access key ID |
| `secret-access-key` | *(AWS env / OIDC)* | Explicit AWS secret access key (masked in logs) |
| `session-token` | *(AWS env / OIDC)* | Explicit AWS session token (masked in logs) |
| `artifact-url-format` | `$S3_ARTIFACT_URL_FORMAT` (`'s3'`) | `s3` emits `s3://<bucket>/<blobKey>`; `presigned` emits a signed `GetObject` URL (**WARNING:** bearer token granting unauthenticated download until expiry; avoid exposing in public repos/logs unless intended) |
| `presign-expires-seconds` | `$S3_ARTIFACT_PRESIGN_EXPIRES_SECONDS` (`'3600'`) | Lifetime of a presigned `artifact-url` in seconds (`1`–`604800`) |
| `presign-access-key-id` | `$S3_ARTIFACT_PRESIGN_ACCESS_KEY_ID` | Optional AWS access key ID used only to sign presigned URLs (store as a variable, not a GitHub Secret) |
| `presign-secret-access-key` | `$S3_ARTIFACT_PRESIGN_SECRET_ACCESS_KEY` | Optional AWS secret access key used only to sign presigned URLs (masked in logs) |
| `presign-session-token` | `$S3_ARTIFACT_PRESIGN_SESSION_TOKEN` | Optional AWS session token used only to sign presigned URLs (masked in logs) |
| `summary` | `$S3_ARTIFACT_SUMMARY` (`'auto'`) | Job Summary mode: `auto`, `metadata`, `with-links`, or `off`. `auto` shows presigned links only in confirmed private or internal repositories and falls back to `s3://` otherwise. `metadata` shows `s3://` only. `with-links` renders presigned links even in public repositories (**WARNING:** bearer links are publicly visible). `off` writes nothing. |

| Output | Description |
|---|---|
| `artifact-id` | Unique 53-bit safe integer artifact ID |
| `artifact-digest` | 64-char hex SHA-256 digest (without `sha256:` prefix) |
| `artifact-url` | S3 URI (`s3://<bucket>/<blobKey>`) by default, or a presigned `GetObject` URL when `artifact-url-format` is `presigned` |

### Download (`download/action.yml`)

| Input | Default | Description |
|---|---|---|
| `name` | *(unset)* | Artifact name to download; omit to match all artifacts in scope |
| `artifact-ids` | *(unset)* | Comma-separated numeric artifact IDs (mutually exclusive with `name`) |
| `path` | `$GITHUB_WORKSPACE` | Destination directory (supports `~` expansion) |
| `pattern` | *(unset)* | Minimatch glob pattern filtering artifact names when `name` is omitted |
| `merge-multiple` | `'false'` | Extract all matched artifacts into `path` (`true`) or `<path>/<name>` (`false`; 1 match still extracts directly) |
| `github-token` | *(unset)* | Accepted for workflow drop-in compatibility; ignored by S3 backend |
| `repository` | `${{ github.repository }}` | Source `owner/repo` scope |
| `run-id` | `${{ github.run_id }}` | Source workflow run ID |
| `skip-decompress` | `'false'` | Write downloaded `.zip` (or raw file) without extracting |
| `digest-mismatch` | `'error'` | SHA-256 verification mismatch handling: `error`, `warn`, `info`, `ignore` |
| `bucket`, `key-prefix`, `region`, `endpoint`, `force-path-style`, `access-key-id`, `secret-access-key`, `session-token` | *(same env fallbacks as `upload`)* | S3 connection overrides |

| Output | Description |
|---|---|
| `download-path` | Resolved absolute destination directory path |

### Merge (`merge/action.yml`)

| Input | Default | Description |
|---|---|---|
| `name` | `'merged-artifacts'` | Name of the consolidated artifact |
| `pattern` | `'*'` | Minimatch glob pattern matching artifact names in the current workflow run |
| `separate-directories` | `'false'` | Extract each matched artifact into `<name>/` before re-archiving (`true`) or combine at archive root (`false`) |
| `retention-days` | *(unset)* | Retention days for the merged artifact; capped by `GITHUB_RETENTION_DAYS` |
| `compression-level` | `'6'` | Zlib level `0`–`9` |
| `delete-merged` | `'false'` | Delete source manifests first and blobs best-effort after the merged artifact commits |
| `include-hidden-files` | `'false'` | Include dotfiles and dot-directories in the merged archive |
| `summary` | `$S3_ARTIFACT_SUMMARY` (`'auto'`) | Job Summary mode: `auto`, `metadata`, `with-links`, or `off`. `auto` shows presigned links only in confirmed private or internal repositories and falls back to `s3://` otherwise. `metadata` shows `s3://` only. `with-links` renders presigned links even in public repositories (**WARNING:** bearer links are publicly visible). `off` writes nothing. |
| `artifact-url-format`, `presign-expires-seconds`, `presign-access-key-id`, `presign-secret-access-key`, `presign-session-token` | *(same env fallbacks as `upload`)* | Presigned `artifact-url` and dedicated signing credential controls |
| `bucket`, `key-prefix`, `region`, `endpoint`, `force-path-style`, `access-key-id`, `secret-access-key`, `session-token` | *(same env fallbacks as `upload`)* | S3 connection overrides |

| Output | Description |
|---|---|
| `artifact-id` | Unique 53-bit safe integer artifact ID for the merged artifact |
| `artifact-digest` | 64-char hex SHA-256 digest (without `sha256:` prefix) |
| `artifact-url` | S3 URI (`s3://<bucket>/<blobKey>`) by default, or a presigned `GetObject` URL when `artifact-url-format` is `presigned` |

## File Permissions

When `archive: true` (the default), `upload` records POSIX permission bits (`0o777`) in the zip archive, and `download` (as well as `merge`) restores execute bits (`0o111`) on Linux and macOS for entries created on Unix or macOS. Special bits (`setuid`, `setgid`, sticky) are never applied, and Windows-origin zip entries do not alter Unix permissions. On Windows runners, `chmod` is skipped cleanly. When `archive: false`, files are stored as raw S3 objects without zip metadata, so execute bits are not applicable.

## ZIP64 (archives larger than 4 GiB)

`upload` and `merge` write ZIP64 archives when the total uncompressed size is at least 4 GiB (`0xFFFFFFFF` bytes) or the archive has at least 65,535 entries. `download` extracts ZIP64 archives. Smaller artifacts stay in the classic ZIP format.

S3 multipart upload uses an 8 MiB part size and at most 10,000 parts, so a single artifact blob can be up to about 80 GiB (`8 MiB × 10,000`).

A real >4 GiB round-trip test is opt-in (`RUN_ZIP64_LARGE_TEST=1`) and is skipped by default in `npm run test:unit`.

## Runtime Tuning Environment Variables

Compatible with `@actions/artifact` transfer tuning variables:

| Environment Variable | Default | Behavior |
|---|---|---|
| `ACTIONS_ARTIFACT_UPLOAD_CONCURRENCY` | `5` | Multipart S3 upload queue concurrency (capped at `32` for `<=4` CPUs, otherwise `min(16 * cpus, 300)`) |
| `ACTIONS_ARTIFACT_UPLOAD_TIMEOUT_MS` | `300000` | Aborts an upload when progress stalls for this duration in milliseconds |
| `ACTIONS_ARTIFACT_MAX_ARTIFACT_COUNT` | `1000` | Maximum non-expired artifacts returned by multi-artifact `download` and `merge` listings (emits a warning when truncated) |

Blob downloads automatically retry transient stream failures up to 5 attempts with a 5-second backoff and a 30-second per-chunk inactivity timeout.
