> Provenance: imported Owner-supplied patch report from installer 2.3.1. Historical test and live-install results below are not validation of the current integration. Current PR checks and independent review are authoritative. No host installation or rename was performed for this integration.

# Versioned image references: final local qualification

Published runtime/maintenance images retain digest-bound acquisition and pair
verification. The installer uses `ours-runtime:<version>-<role>` and
`ours-maintenance:<version>-<role>` directly for Compose, maintenance, qualification
and build-record copying. Legacy/source-built installations retain their existing
project tags; a private runtime marker keeps explicit local builds distinct even
when their source policy also has a published generation.

Update publication retains its temporary compatibility tags for retry safety.
After service readiness, an old project alias is removed without force only when
its replacement resolves to the same image ID. Shared version tags survive removal
of one installation or staging candidate. Image-reference changes do not themselves rename existing projects. Fresh-install
project naming is described below; recorded projects remain unchanged automatically.

New release builds add direct component version labels. No existing published
image is rebuilt merely to change labels; readable references use the verified
image bytes.

## Verification

Final Linux run (Node 24.22.1, non-root user, umask 022): **1256 tests,
1243 passed, 13 skipped, 0 failed**. Includes all installer and release-script
tests, with image selection, interrupted publication, local-build fallback,
Docker/Podman compatibility, lifecycle and removal coverage. The complete log is
retained in the umbrella's `local/readable-image-tags/` directory.

Initial macOS full-runtime tests were not a valid qualification environment for
Linux ownership and process tests. Linux test setup required git/Python, a non-root
user and umask 022. The broad run caught a missing guard for legacy partial records;
that defect was corrected before the final passing run and deployment.

## Local installation

Installer modules and installation files were backed up before replacement.
The earlier image-reference rollout used the supported `server restart` command.
The subsequent project rename was a separate, explicitly authorized local operation,
not an installer migration feature. See the project-naming verification below.

The current published runtime remains 372442483 bytes. OCI component labels apply
to the next image build; this migration preserves existing verified image bytes.
The original cause of the missing project tags was not established; no background
repair process was added. A later unpatched upstream package replaces the local
installer fix until the patch is accepted upstream.


## Readable Compose projects

Fresh workspace installations select `ours-workspace`; plugin-only installations
select `ours-tools`. Foreign collisions use the next available numeric suffix
starting at `-2`. Inventory includes stopped containers and unused volumes/networks.
Resources carry `network.ours.installation-root` and `network.ours.instance-id`.
The selected project is saved and reused; retrying the same installation does not
implicitly create another instance. New-name allocation is only called when
initializing a selection, never when starting/updating an existing selection.

The recovery overlay labels services, volumes and the project network. Removal
journals accept the versioned naming policy; volume/network removal additionally
requires matching installation labels. Build candidates retain their internal
unique names and do not inherit the public naming-policy marker.

### Executed checks

- Unit/integration coverage: free name, foreign stopped container, foreign volume,
  foreign network, multiple occupied names, another instance/root, reuse after a
  lower name becomes free, plugin-only selection, engine errors, removal journal
  validation and refusal to delete foreign resources.
- Real Docker checks separately created an unrelated container, volume and network
  occupying the base namespace. Each selected `ours-workspace-2`, left the foreign
  resource unchanged, and reused the selection on retry and after the foreign
  resource disappeared. All test resources were removed. Empty namespace selected
  and reused `ours-workspace`.
- Full Linux installer/release tests: 1256 total, 1243 passed, 13 skipped, zero
  failures. A prior concurrent run hit an existing readiness-test deadline; that
  file passed separately and the final full run passed at concurrency 2.
- Local one-off rename: stopped the old installation, archived both volumes, copied
  them into new labelled volumes, compared 434 entries including file hashes,
  modes, uid/gid and mtimes, then started via the installed command. Stale Unix
  sockets are not archived as persistent data.
- Verified all five services healthy, unchanged image IDs and instance UUID, and
  authenticated access to 14 identities via the existing profile and URL. The
  daemon's initial cold restoration exceeded Compose's health window; after it
  became healthy, repeating `server start` completed the remaining services.
- Removed only the verified old project's stopped containers, volumes, network and
  image aliases after verification. Offline backups remain available for rollback.

The resulting Compose group is `ours-workspace`, with `ours-workspace-daemon-1`,
`ours-workspace-telegram-1`, `ours-workspace-cowork-1`,
`ours-workspace-messenger-1` and `ours-workspace-gateway-1`.

Evidence is retained outside the shipping package in
`local/readable-image-tags/project-collisions.json`, `project-volume-proof.json`,
`readable-project-final.json` and `project-names-linux-tests.log`.

## Optional components implemented

The earlier upstream question is now implemented: fresh workspace setup offers
optional Telegram, and `ours-install configure` enables/disables it later without
changing versions or deleting data. See [optional-components.md](optional-components.md)
for the component analysis, commands, defaults, dependency boundaries, recovery
contract and validation. Existing installs retain their service selection.
