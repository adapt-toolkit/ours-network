# Security remediation after rebasing onto main 2.2.3

Base main: `d3ed4181be262c4e0572facc4c26d5365b090c0a`.
The final tested image source checkpoint is
`f5188251fe945d7940b7c573f5f36f1332c83462`; subsequent commits add test harness
corrections and validation evidence, not changes to those image build inputs.
This report supersedes the original bookworm experiment's security outcome.
No images or source changes were published remotely.

## Remediation and scope

- Both build and runtime stages use digest-pinned Node 24.22.1 on Debian trixie.
  Node itself and the official Ours package selection remain unchanged relative
  to the fresh main release selection. Build/runtime glibc families stay aligned.
- apt upgrades the base packages before installing required tools. Runtime still
  contains TLS certificates and util-linux/flock, without compiler/Python/Git.
  A cached build does not guarantee fresh apt packages: force fresh base-stage
  execution when remediating later advisories, and always rerun the gate.
- Remove build-only npm/npx/yarn from both final stages after all package
  installation and provenance generation. The npm-bundled vulnerable tar,
  brace-expansion and undici copies are absent, rather than suppressed in scans.
  Runtime services and maintenance operations invoke Node directly. Runtime
  package installation with npm inside the container is intentionally unavailable.
- A scoped npm override changes notifications' pinned ws 8.22.0 to 8.23.1,
  retaining the ws 8 API. Other installed application-package versions and
  integrities are checked against the freshly built main baseline. No broad
  forced upgrade of all transitive application dependencies is used.
- No Critical/High/KEV exemption, ignore list or scanner-policy weakening.

Debian's source-level bookworm zlib record includes an ignored MiniZip issue;
trixie is marked fixed. Moving to trixie avoids requiring a vulnerability
disposition in this strict gate:
https://security-tracker.debian.org/tracker/CVE-2023-45853

## Security result

All four exact final OCI candidates passed the complete gate, followed by another
verification of evidence freshness, policy identity and candidate identity:

| Variant | Gate | Blocking findings | KEV matches | Evidence/alias errors |
| --- | --- | ---: | ---: | ---: |
| server runtime | pass | 0 | 0 | 0 |
| server maintenance | pass | 0 | 0 | 0 |
| daemon runtime | pass | 0 | 0 | 0 |
| daemon maintenance | pass | 0 | 0 | 0 |

Each scan still reports 227 findings, including HIGH findings without a reported
fix. These are allowed by the requested policy unless they match KEV. A pass is
not a claim of zero vulnerabilities or exhaustive native-library coverage.
Critical always blocks; High blocks when a fix is available; any KEV match
blocks regardless of severity/fix. Incomplete or stale evidence also blocks.
Advisory reads used an existing GitHub token in process environment only; no
credential is included in source, reports or artifacts.

See `secure-main-security-summary.json` for candidate IDs, OCI archive hashes,
timestamps, scanner version, severity counts and selected installed versions.
Historical results expire; release must obtain fresh passing evidence.

## Size against the newly fetched main

Both sides were actually built for linux/amd64. The comparison verifies equal
official source selections and refuses unexpected application dependency
changes; only removal/replacement of the vulnerable ws 8.22.0 entry is permitted.
Unlike the first experiment, this is a remediated payload comparison, not a
byte-identical package-payload comparison.

| Variant | Main bytes | Remediated bytes | Reduction |
| --- | ---: | ---: | ---: |
| server runtime | 1,238,763,334 | 372,362,591 | 69.9% |
| server maintenance | 1,244,844,514 | 378,444,269 | 69.6% |
| daemon runtime | 1,222,441,527 | 356,193,466 | 70.9% |
| daemon maintenance | 1,228,522,643 | 362,275,184 | 70.5% |

Metric: Docker inspect Size, uncompressed image bytes, not registry transfer or
deduplicated host disk usage. Exact immutable IDs, metadata and dependency deltas
are in `secure-main-image-size-proof.json`. All eight images passed SQLite,
ADAPT native import, read-only/no-network, arbitrary UID checks.

## Regression strategy and existing tests

Existing tests alone are insufficient: much of the installer suite uses fixtures
and does not run the exact shipped native libraries or system package set.
The full suite after rebase passed on non-root Linux/Node 24.22.1: 1,192 tests,
1,179 passed, 13 skipped, zero failures. Release suite: 48 passed. Gate unit
suite: 26 passed. Targeted OCI/release suite: 10 passed. All four final images
also passed the existing local release qualification.

### Reproducible bind-mount recovery defect: fixed

The failure was reproducible, not intermittent: both the original main image and
our earlier candidate failed again with EACCES on the same macOS bind-mount
fixture. Minimal isolation showed recursive `fs.cpSync` fails while explicit
`mkdirSync` and `copyFileSync` succeed under the same UID/GID and permissions.
Creating a file with mode 0200 failed on that mount; mode 0600 succeeded. This
matches the reported Node C++ copy/VirtioFS interaction in
https://github.com/nodejs/node/issues/65497 .

The product's `copyPrivateTree` now copies its already-validated inventory with
private directories and exclusive file copies, then restores private modes and
exact timestamps. It does not relax ownership/link checks, enable root, loosen
state permissions, ignore EACCES or skip the failing test. The regression test
also checks restrictive umask, unchanged source, empty directories, timestamps,
link rejection and refusal to overwrite an existing destination.

The previously failing bind-mount recovery test passed three consecutive times
after the source fix. Final rebuilt maintenance images are additionally checked
for byte-identical fixed source and the same opt-in recovery test is rerun.
The full Linux test suite covers the affected maintenance/recovery callers.
This fixes an existing upstream defect; it is not merely reclassifying the
failure as an acceptable environment limitation.

The separate `scripts/verify-local-service-regression.mjs` qualification uses
fresh Docker volumes, an internal network, no published host ports and disposable
identity/state. It exercises the real daemon, Telegram, Cowork, Messenger and
notifications, correct CLI profile/daemon-prefix routing, SQLite/ADAPT, ws echo,
authorized/unauthorized HTTP behavior, restart and maintenance backup/restore.
The final run passed: all four services were healthy after restart and again
after real maintenance backup/restore; the test identity was retained. Both
authorized notifications summary and unauthorized request refusal passed, along
with ws echo and native checks. See `secure-main-services-result.json` and the
handoff's execution log. The scenario cleans up only its own project and data.

## Reproduction

Use the release build/scan procedure in `ghcr-slim-images.md` with the current
plan and separate fresh output directories. Do not execute publish/tag during
local review. After loading and qualifying the candidate images:

```sh
node scripts/verify-local-service-regression.mjs
node scripts/verify-local-image-set.mjs /tmp/secure-size.json --security-updates
```

The comparison expects a fresh-main four-image set tagged
`ours-main-baseline-<role>:<target>` and candidate tags `ours-ci-<role>:<target>`.
Build the baseline from the exact base SHA above, without applying this patch.
No product service on the host needs replacement for these checks.

Hosted Actions, actual GHCR promotion/anonymous pulls, long-running production
load and external-broker/Telegram delivery were not verified by this offline
qualification. Docker runner image-store compatibility remains a hosted check.
