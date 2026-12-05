# Presigned artifact URL

Presigned artifact URL keeps `s3://` as the default and, when requested, puts a signed GetObject URL in `artifact-url`.

## Sub-features

- `presigned-get` returns a URL whose body is the uploaded zip.

## How to get to it (user POV)

- Add `artifact-url-format: presigned` and optional `presign-expires-seconds` to `uses: toyamagu-2021/github-s3-artifact/upload@v0` or `uses: toyamagu-2021/github-s3-artifact/merge@v0` (or set env fallbacks `S3_ARTIFACT_URL_FORMAT` and `S3_ARTIFACT_PRESIGN_EXPIRES_SECONDS`).
- Optionally supply dedicated signing credentials via `presign-access-key-id`, `presign-secret-access-key`, and `presign-session-token` (or `S3_ARTIFACT_PRESIGN_*` env fallbacks) to sign with a separate IAM identity.
- From this checkout, `uses: ./upload` runs `dist/upload/index.js` and `uses: ./merge` runs `dist/merge/index.js`.

## Driving it with verify-github-s3-artifact

Preconditions:

- Doctor prints `doctor ok` for this state.
- This state has no manifest named `presigned-one`.

- **Place the file.** Write `dist-fixture/app.txt` containing `hello from verify` and a trailing newline. The helper does this inside the scratch workspace.
- **Upload.** Run `node .cursor/skills/verify-github-s3-artifact/scripts/verify.mjs drive presigned-url`. Inputs are `name=presigned-one`, `path=dist-fixture/app.txt`, `artifact-url-format=presigned`, and `presign-expires-seconds=120`. Exit code is `0`.
- **Read the URL.** `artifact-url` starts with `http` and contains `/blobs/<artifact-id>`. It is not an `s3://` URI. On this MinIO endpoint the scheme is `http`. AWS endpoints sign `https`.
- **Download the URL.** `GET` that URL returns HTTP 200. The body sha256 equals `artifact-digest`. The zip entry `app.txt` matches the workspace file.

## Gotchas

- The default format stays `s3://`. This drive opts in and exercises `upload` with the main upload credentials (not `merge` or dedicated `presign-*` credentials).
- The default expiration is `3600` seconds and valid values are integers in `1..604800` (out-of-range values fail validation). This recipe sets `120` seconds.
- Presigned URLs act as bearer tokens granting unauthenticated download access until expiry. `summary.md` records only the scheme, not the query string, though `github-output.txt` in the evidence directory still holds the full signed URL.
- In GitHub Job Summaries (`summary`, default `auto`), clickable presigned download links render only when `GITHUB_EVENT_PATH` confirms a `private` or `internal` repository (otherwise falling back to `s3://` with a note). Use `summary: metadata` to always emit `s3://`, `with-links` to force links, or `off` to disable. The helper leaves `GITHUB_STEP_SUMMARY` unset, so Job Summary output is not exercised here.
