# Changelog

## [0.3.0](https://github.com/toyamagu-2021/github-s3-artifact/compare/v0.2.0...v0.3.0) (2026-11-29)


### ⚠ BREAKING CHANGES

* **summary:** replace include-in-summary with summary (auto | metadata | with-links | off) ([#53](https://github.com/toyamagu-2021/github-s3-artifact/issues/53))

### Features

* **summary:** replace include-in-summary with summary (auto | metadata | with-links | off) ([#53](https://github.com/toyamagu-2021/github-s3-artifact/issues/53)) ([373f008](https://github.com/toyamagu-2021/github-s3-artifact/commit/373f008b286511b57a36d24a1971b4baa4f33f68))

## [0.2.0](https://github.com/toyamagu-2021/github-s3-artifact/compare/v0.1.4...v0.2.0) (2026-11-29)


### Features

* **presign:** support dedicated credentials for presigned artifact URLs ([#44](https://github.com/toyamagu-2021/github-s3-artifact/issues/44)) ([1adf41b](https://github.com/toyamagu-2021/github-s3-artifact/commit/1adf41b51561330240e225380ccd43b20e62a42f))
* **summary:** write uploaded and merged artifacts to GitHub Job Summary ([#50](https://github.com/toyamagu-2021/github-s3-artifact/issues/50)) ([47fb8f9](https://github.com/toyamagu-2021/github-s3-artifact/commit/47fb8f998706df5f0da03af1b94c5ea0e3f3c492))
* **zip:** add ZIP64 support for archives over 4 GiB ([#51](https://github.com/toyamagu-2021/github-s3-artifact/issues/51)) ([0e7ec6a](https://github.com/toyamagu-2021/github-s3-artifact/commit/0e7ec6a63d1889f286c46fc1328c696fb055f34a))
* **zip:** preserve execute bits on archive extraction ([#47](https://github.com/toyamagu-2021/github-s3-artifact/issues/47)) ([6ca9c6e](https://github.com/toyamagu-2021/github-s3-artifact/commit/6ca9c6e497bc4ca955f4d2151569649a78e7a960))


### Bug Fixes

* shorten root action description for Marketplace (under 125 chars) ([#45](https://github.com/toyamagu-2021/github-s3-artifact/issues/45)) ([114494a](https://github.com/toyamagu-2021/github-s3-artifact/commit/114494a772fa9c44dd6401f7fe5b5d796844e3c4)), closes [#42](https://github.com/toyamagu-2021/github-s3-artifact/issues/42)

## [0.1.4](https://github.com/toyamagu-2021/github-s3-artifact/compare/v0.1.3...v0.1.4) (2026-11-28)


### Bug Fixes

* **terraform:** drop OIDC trust conditions STS does not map ([#29](https://github.com/toyamagu-2021/github-s3-artifact/issues/29)) ([8e65ed2](https://github.com/toyamagu-2021/github-s3-artifact/commit/8e65ed21ae6f6dbae46b428eb54fa6d1d2182541))

## [v0.1.3](https://github.com/toyamagu-2021/github-s3-artifact/compare/v0.1.2...v0.1.3) - 2026-11-28

### Fixes
- fix(storage,download): filter expired manifests in listManifests and create empty download-path by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/21

## [v0.1.2](https://github.com/toyamagu-2021/github-s3-artifact/compare/v0.1.1...v0.1.2) - 2026-11-27

### Features
- feat(merge): add the upload-artifact merge sub-action by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/15
- feat(runtime): honor artifact concurrency, stall, and list caps by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/16
- feat(upload): add an opt-in presigned artifact-url by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/18

### Fixes
- fix(windows): keep drive roots and expand backslash tilde paths by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/17

### Maintenance
- docs(verify): fix feature map drift from verification skill audit by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/20

## [v0.1.1](https://github.com/toyamagu-2021/github-s3-artifact/compare/v0.1.0...v0.1.1) - 2026-11-26

### Maintenance
- chore(repo): pin Actions and add Dependabot by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/7
- Add project-local verification skill (verify-github-s3-artifact) by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/13
- chore(deps): bump Actions, Vitest 5, and minimatch by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/14

## [v0.1.0](https://github.com/toyamagu-2021/github-s3-artifact/commits/v0.1.0) - 2026-11-25

### Features
- feat(actions): add S3ArtifactStore, runUpload, and runDownload actions by @toyamagu-2021 in https://github.com/toyamagu-2021/github-s3-artifact/pull/1
