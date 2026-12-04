# Local GHCR/slim candidate validation

**Historical first experiment.** For the rebased main 2.2.3 implementation,
security remediation and four passing gate results, see
[security-remediation-20261203.md](security-remediation-20261203.md).
The blocked scans and size numbers below describe the earlier bookworm build.

This change keeps the four existing release variants (runtime/maintenance ×
server/daemon) and the existing amd64 support contract. It does not split services
or promise native arm64 support. No GHCR publication was performed.

New release descriptors use public ghcr.io/adapt-toolkit/ours-runtime and
ours-maintenance. Exact legacy Docker Hub descriptors remain valid for retained
repair/rollback generations; arbitrary repositories remain rejected. Missing
prebuilt selections require explicit OURS_BUILD_LOCALLY=1 instead of silently
building. Published pull failures never switch to source builds.

Runtime and maintenance now share a digest-pinned Node bookworm-slim base with
CA certificates and util-linux. The full compiler stage stays isolated. Vendor
archives, package locks and provenance remain intact because the existing
runtime verifier uses them. There is no scanner or CI-only Python in the images.

## Reproducible local checks

Use the base main 8263b0913dc3496efd957d553386f4134f9c83e7 and this branch with
the same release plan and selected package versions. Stage a separate baseline
context from main before modifying the Dockerfile. Give baseline outputs the
`ours-size-baseline-<role>:<target>` names and candidates
`ours-ci-<role>:<target>`. Build all four outputs in each context, without push.

```
node scripts/prepare-installer.mjs
node scripts/release-images.mjs plan --commit <full-source-sha> --kind release --out /tmp/plan.json
node scripts/release-images.mjs stage --plan /tmp/plan.json --out /tmp/candidate
(cd /tmp/candidate && docker buildx bake --file docker-bake.json)
node scripts/release-images.mjs qualify-local --plan /tmp/plan.json
node scripts/verify-local-image-set.mjs /tmp/size-proof.json
```

The comparison asserts equal package/lock/dependency-tree/build-context/policy
hashes, smaller image sizes, native SQLite query and ADAPT module import,
non-root arbitrary UID, read-only rootfs and no network. It requires flock and
rejects git/gcc/g++/make/Python/Trivy in the candidate. The checked-in size report
records actual immutable IDs and uncompressed Docker image Size bytes. It is not
a registry transfer-size measurement or a claim that the entire install uses
four independent copies of shared layers.

## OCI and security path

For release candidates use the docker-container BuildKit driver and
`stage --oci-dir /tmp/oci`. Grant bake write access only to that output directory.
The ordinary docker exporter cannot preserve the attestation manifest list.
Export OCI archives once; `image-security-release.mjs load` imports just runnable
children for smoke testing. `scan` assesses those children and binds them to the
retained archive and intended platform. Reject unscanned sibling platforms.
`publish` first checks all decisions, then rechecks each candidate immediately
before copying the same OCI archive with skopeo --all --preserve-digests. It never
rebuilds the image and retains its SBOM/provenance. Publication is a separate
command and was not executed locally.

The Atlas-derived gate blocks critical, fixable high and KEV findings, and fails
closed on stale/incomplete evidence. See tools/image_security/UPSTREAM.md.
Node executable and native addon inventories cover both production package roots,
including maintenance Koffi. Static native supplier coverage remains a stated
limitation, not an assurance of exhaustive CVE detection.

The first actual daemon scan found 33 fixable-high and one critical blocking
findings; advisory API rate limiting also made the assessment incomplete. This
is not a security pass. Do not weaken the gate or publish these candidates to
obtain a green release. Dependency/base remediation and a fresh complete scan
are required before release. All four final OCI candidates were scanned: daemon variants each have 304 findings
(33 fixable-high and one critical); server variants each have 305 findings
(34 fixable-high and one critical). All four decisions are incomplete, with
unresolved advisory lookups as well as known blocking findings. See
`slim-security-summary.json`. Finding counts are scanner records, not unique CVEs.

## Completed local validation

- Four baseline images and four slim images built successfully from the same
  selected dependency payload. `slim-image-size-proof.json` records immutable IDs.
- Uncompressed sizes in bytes: server runtime 1,238,763,334 → 341,750,977
  (-72.4%); server maintenance 1,244,844,482 → 347,832,125 (-72.1%);
  daemon runtime 1,222,441,527 → 325,429,170 (-73.4%); daemon maintenance
  1,228,522,675 → 331,510,302 (-73.0%).
- Separate four-target OCI build with provenance/SBOM completed; runnable children
  loaded and passed existing release qualification. Archive/config/platform
  bindings are in `slim-oci-binding-proof.json`. These independent OCI builds have
  different IDs from the paired size experiment; do not conflate the two reports.
- Complete npm test suite in a disposable non-root Linux container with Node
  24.22.1: 1,178 tests, 1,165 passed, 13 skipped, zero failures. Release suite:
  48 passed, zero failures. The test runner was Linux arm64; shipped images remain
  linux/amd64, exercised separately through Docker emulation on this host.
- Python gate unit tests: 26 passed. After final promotion-helper hardening,
  OCI/release unit tests: 10 passed; archive bindings checked again for all four.
- All eight paired images passed native SQLite/ADAPT, read-only/no-network,
  arbitrary-UID checks. No compiler, Git, Python or scanner in candidate runtime.
- Hosted GitHub Actions, anonymous GHCR pulls and actual promotion remain untested:
  no remote publication was authorized or attempted. The hosted runner must also
  provide Docker config-ID/archive semantics compatible with the gate; an
  incompatible image store fails closed and needs runner configuration.
  Local builds and tests pass;
  security approval does not. Installed Ours services were not replaced.

To inspect the retained candidate locally: `docker image inspect
ours-ci-server:runtime` (and maintenance/daemon variants). Baselines remain under
`ours-size-baseline-<role>:<target>`. These tags are test artifacts, not installation
changes. Release enablement additionally needs dependency/base remediation,
a complete fresh gate pass and a separately authorized hosted release run.

## Hosted image-store contract

The strict scanner binds Docker's image ID to the actual saved config bytes.
Containerd stores can return a manifest/index ID instead; those semantics are
unsupported by this gate and fail closed. Both PR and release image jobs use
an isolated, pinned Docker 29.8.1 classic overlay2 daemon. Before product builds,
`tools/image_security/check_store.py` builds a disposable scratch probe and
verifies its exported config hash, platform, labels and ordered layer DiffIDs.
It repeats archive verification under a fresh Docker config and through skopeo's
Docker daemon transport. An explicit Unix DOCKER_HOST keeps Docker CLI and anonymous digest qualification
on the same daemon; skopeo requires explicit `--src-daemon-host` and
`--dest-daemon-host` flags for its daemon transports. The preflight checks both
source export and destination import against the same saved config identity. Production host configuration
is unchanged. The retained OCI archive and original strict scan/promotion checks
remain authoritative; the runner preflight does not replace them.

Debian's generated temporary XZ issues also carry bare explanatory links to
`tukaani.org/xz/#_...` beside the authoritative repository GHSA. These links
supply no aliases and receive no policy exemption. They are recognized only
with a leading GHSA and its unique matching `tukaani-project/xz` advisory;
upstream identity, OSV/alias, KEV and severity checks still apply. Unknown,
conflicting or malformed references keep the gate incomplete.
