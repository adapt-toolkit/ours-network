# Provenance

Portable gate and tests adapted from sergesha/claude-essentials at
ba443823a92e2ffe4696731c461070da82b9b852 (MIT; see LICENSE.upstream).
Ours changes: repository and policy identity, Dockerfile policy binding, required
OS/npm inventory and producer allowlist. No Atlas-specific dispositions are applied.
Trivy and its database run only in CI, never in the published runtime image.
Native linkage remains an explicitly reported coverage limitation.
