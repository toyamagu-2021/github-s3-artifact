# github-s3-artifact verification map

This directory is the maintained source for the user-facing upload, download, and merge actions. Read this index, then use the matching feature file.

## Baseline preconditions

- The checkout is `toyamagu-2021/github-s3-artifact`.
- `npm ci` and `npm run build` have been run from the repo root.
- `node .cursor/skills/verify-github-s3-artifact/scripts/verify.mjs launch` has printed `VERIFY_STATE`.
- `doctor` prints `doctor ok` for that state.
- The published workflow references are `uses: toyamagu-2021/github-s3-artifact/upload@v0`, `uses: toyamagu-2021/github-s3-artifact/download@v0`, `uses: toyamagu-2021/github-s3-artifact/merge@v0`, and the root composite wrapper `uses: toyamagu-2021/github-s3-artifact@v0` (`action: upload | download | merge`). Local drives run the built bundles directly.
- Drive only the instance this verification run started.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise.
- Treat every command as literal.
- Pass `--state` when the current pointer belongs to another live instance.
- The helper writes `GITHUB_OUTPUT` itself. Do not reuse an output file across drives.
- A second `upload-archive` on the same state conflicts with `build-dist`. Launch again for a fresh run id.
- Restore nothing in the MinIO bucket during the recipe. Cleanup deletes that MinIO data directory. Leave proof files in `evidence/runs/`.

## Proof and skip reporting

- Record the feature id, exit code, action outputs, and the S3 key, ETag, and size when the feature stores an object.
- Read the stored object or the extracted file. Do not stop at the action log.
- Report an unreachable path with the command you ran and the unmet precondition.
- Do not mark a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file has an H1, one paragraph, and these H2 sections in order.

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with verify-github-s3-artifact`
4. `Gotchas`

## Features

- [Upload an archived artifact](./upload-archive.md) stores one file in a zip and checks the step outputs plus the blob and manifest.
- [Upload a raw file](./upload-raw.md) stores one file without a zip and uses the basename as the artifact name.
- [Download by name](./download-by-name.md) extracts one named artifact into the destination directory.
- [Reject a duplicate name](./reject-duplicate.md) keeps the first object when a second upload does not set overwrite.
- [No matching files](./no-files.md) covers warn, error, and ignore when the path matches nothing.
- [Artifact list cap](./artifact-list-cap.md) returns only the first N artifacts when `ACTIONS_ARTIFACT_MAX_ARTIFACT_COUNT` is set.
- [Presigned artifact URL](./presigned-url.md) returns a signed GetObject URL and the bytes at that URL match the stored zip.
- [Merge artifacts](./merge-artifacts.md) combines two artifacts from the same run and deletes the sources.

## Not in this map

These user-facing paths are not recipes yet.

- Root composite action wrapper (`action.yml` with `action: upload | download | merge` and unsupported-action validation)
- GitHub Job Summary (`summary: auto | metadata | with-links | off`, `S3_ARTIFACT_SUMMARY`, `GITHUB_STEP_SUMMARY`, and `GITHUB_EVENT_PATH` visibility gating for presigned links in `src/shared/summary.ts`)
- Dedicated presigning credentials (`presign-access-key-id`, `presign-secret-access-key`, `presign-session-token`, and `S3_ARTIFACT_PRESIGN_*` env fallbacks in `src/shared/s3-config.ts`) and `merge` with `artifact-url-format: presigned`
- POSIX execute-bit preservation on archive creation and extraction (`src/core/archive-zip.ts`, `src/core/extract-zip.ts`)
- ZIP64 archives (`>= 4 GiB` uncompressed or `>= 65535` entries in `src/core/archive-zip.ts` and `src/core/extract-zip.ts`)
- `overwrite: true`
- A later `GITHUB_RUN_ATTEMPT` that replaces one artifact and leaves another
- `retention-days`, `expiresAt`, and the `s3-artifact-retention-days` tag
- Hidden files, symlinks, and multi-path globs with `!` exclusions
- `compression-level`
- Download by `artifact-ids`, `pattern`, `merge-multiple`, `skip-decompress`, or named download of a raw (`archive: false`) artifact
- `digest-mismatch`
- A zip-slip archive
- Download from another `repository` or `run-id`
- Credential inputs and secret masking
- Merge options `separate-directories`, `delete-merged: false`, and no-match errors
- Runtime tuning env vars `ACTIONS_ARTIFACT_UPLOAD_CONCURRENCY` and `ACTIONS_ARTIFACT_UPLOAD_TIMEOUT_MS`
