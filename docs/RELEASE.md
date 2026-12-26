# Release & Verification Guide

This repository uses an explicit, immutable release pipeline so that every published version tag, tarball, Helm chart, and offline bundle is verifiable and reproducible.

## 1. Publishing a Release (Maintainers)

Releases are triggered explicitly via **Actions → `🍰 Release` (`.github/workflows/release.yml`)** on `main` or a `release/*` maintenance branch.

### Preconditions
1. Update `charts/univer-stack/Chart.yaml` (`version: <X.Y.Z>`) and all image versions in `docker-compose/.env` and `charts/*/values.yaml`, then merge to `main` (or `release/<line>`).
2. Ensure the target tag `v<X.Y.Z>` does not already exist (published version tags are immutable and never overwritten).

### Inputs
| Input | Required | Description |
| :--- | :--- | :--- |
| `version` | Yes | Exact SemVer without leading `v` (must match `charts/univer-stack/Chart.yaml`, e.g. `1.7.0-alpha.3` or `1.6.4`) |
| `dry_run` | No (`false`) | Runs all contract checks, tarball packaging, SQL extraction, and checksum/digest generation without uploading to OSS/ACR or creating tags/releases |
| `skip_downstream_dispatch` | No (`false`) | Skips emitting the post-release event for downstream offline bundle automation |

### Pipeline Stages
1. **`prepare`**: Validates SemVer, asserts `inputs.version == Chart.yaml` (or verifies a merged 1:1 sync PR on `push`), and verifies tag `v<version>` does not exist (`dry_run=true` downgrades an existing tag to a warning so you can rehearse on `main`).
2. **`publish-versioned`**: Packages `docker-compose` and SQL tarballs (extracting database schemas from the public immutable `release/universer-sql:${UNIVERSER_SQL_VERSION}` image), generates `SHA256SUMS` and `IMAGE_DIGESTS.txt`, uploads versioned artifacts to `releases/v<version>/`, and pushes Helm charts to OCI ACR.
3. **`finalize`** (`dry_run=false` only): Creates immutable annotated Git tag `v<version>` and creates the GitHub Release attaching `SHA256SUMS` and `IMAGE_DIGESTS.txt`.
4. **`emit-release-event`** (`dry_run=false` and `!skip_downstream_dispatch`): Emits a signed OIDC `public-promote` event after the tag and GitHub Release are published so offline bundles are built and attached asynchronously.
5. **`promote-latest`** (`dry_run=false` and stable releases only): Performs server-side OSS copy from `releases/v<version>/*` to `releases/latest/*` and updates `tool/install.sh` and `tool/get-universer.sh`.

## 2. Offline All-in-One Bundles & Retries

**Actions → `☀️ AllInOne` (`.github/workflows/all-in-one.yml`)** is triggered explicitly via `workflow_dispatch` to build or retry offline bundles for an existing release tag:
- `tag`: Release tag (e.g. `v1.7.0-alpha.3`)
- `arch`: `all` | `amd64` | `arm64` | `k8s`

Completed builds upload both the `.tar` bundle and its `.tar.sha256` checksum to OSS and attach the `.sha256` file to the GitHub Release.

## 3. Verifying Downloaded Artifacts (Users & Auditors)

Every GitHub Release includes two attestation files as release assets:
- **`SHA256SUMS`**: SHA-256 checksums for `univer-server-docker-compose-v<version>.tar.gz` and `univer-server-sql-v<version>.tar.gz` (offline bundles also publish `<bundle>.tar.sha256`).
- **`IMAGE_DIGESTS.txt`**: Immutable `sha256:...` container image digests resolved from `docker-compose/.env` at release time.

### Verify Tarball Integrity
```bash
# Download SHA256SUMS from the corresponding GitHub Release, then run:
sha256sum -c SHA256SUMS --ignore-missing
```

### Verify Offline Bundle Integrity
```bash
sha256sum -c all-in-one.amd64.<version>.tar.sha256
```

### Verify Container Image Digest
```bash
docker buildx imagetools inspect <image-from-IMAGE_DIGESTS.txt> --format '{{.Manifest.Digest}}'
```
