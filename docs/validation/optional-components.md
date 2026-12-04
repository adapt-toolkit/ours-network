> Provenance: imported Owner-supplied patch report from installer 2.3.1. Historical test and live-install results below are not validation of the current integration. Current PR checks and independent review are authoritative. No host installation or rename was performed for this integration.

# Optional workspace components and configure

## Component boundary

| Component | Independent choice in a full workspace? | Reason |
| --- | --- | --- |
| Telegram bridge | Yes | Only connects Telegram chats/groups/topics to Ours. |
| Claude Code and Codex integrations | Already selectable | Client integrations, separate from server services. |
| Fleet | Already selectable in applicable client setups | Needed for managed agents and the full App workspace workflow; not needed by tools-only installations. |
| Cowork | No independent checkbox in this change | Supplies mission rooms and workspace management; gateway readiness verifies its management API. |
| Messenger | No independent checkbox in this change | Hosted App calls its contacts, conversations, files and invitation APIs. |
| Notifications | Not independently deployed today | Runs in the Messenger container and participates in the App notification experience. |
| Daemon | Required | Shared identities and communication. |
| Gateway | Required for the supported container workspace/client setup | Provides the authenticated service endpoints clients use. |

Tools-only installation remains the existing alternative for users who need agent
communication without the complete workspace. This change does not invent arbitrary
combinations that the PWA cannot support.

## New installation

Both recommended and customized interactive workspace setup ask:

```
Which optional components should be enabled?
[ ] Telegram bridge — connect Telegram chats to Ours
```

Telegram is initially unselected. The equivalent unattended option is
`--optional-components telegram` or `--optional-components none`; omission on a
fresh installation defaults to none. Client-only and tools-only setups do not ask
this question and reject workspace-component options. Explicit CLI selections do
not prompt again.

The existing `services` array in `installation.json` is the authoritative retained
selection. Old installations retain Telegram if it was included. Update/repair
never replace that selection with new-install defaults; an explicit conflicting
selection directs the user to configure instead.

## Existing installation

```
ours-install configure
ours-install configure --enable telegram
ours-install configure --disable telegram
ours-install configure --optional-components none --dry-run
```

`--state-dir PATH` selects a particular installation. Without it, discovery uses
managed home folders and verified Compose project/working-directory metadata.
Multiple discovered installations require a choice. The existing-install welcome
screen also offers Configure optional components.

Disabling stops and removes the Telegram container (or its native service), and
removes its route and discovery entry. It retains all Telegram data and credentials.
Enabling reuses those credentials, creates the service and starts it if the daemon
was running. A stopped installation remains stopped; the selected component starts
with its next normal start. Running daemon, Cowork and Messenger are not restarted;
the gateway is recreated to apply route changes and its readiness is checked.

This controls enabled services. Published server images are shared prebuilt images:
Telegram package bytes remain in that image, and unrelated consumers still use it.
Disabling Telegram does not claim to shrink the image or delete shared packages.
Persistent-data deletion is intentionally not part of configure.

The Docker recovery overlay puts disabled Telegram behind an inactive Compose
profile, so an ordinary Compose up also does not activate it. Managed start/update
use the retained service list. Gateway discovery accepts Telegram's absence, and
its runtime capability check is skipped when the service is disabled. No PWA or
wire-protocol changes are included.

## Failure handling

Configure uses the existing installation lock and retained selection. It refuses
an unfinished runtime/gateway update. It applies the selected service changes and
saves the component selection after they succeed. A failed operation reports the
error and leaves the saved selection unchanged; data and credentials are retained.
Runtime files or services may have partially changed; inspect server status before
continuing with the desired configuration.
No component recovery journal, automatic retry, identity or source-version rotation
is introduced. Preview and already-selected operations do not mutate.

## Update commands

`ours-install update` already runs the latest stable installer and opens its normal
setup/update flow; `ours-install update --nightly` chooses nightly. Explicit
`ours-install server update ...` and `ours-install all update ...` also exist.
There is no `upgrade` command. Configure changes components at the retained version;
update changes versions while retaining components.

## Validation

Automated tests cover parser errors, fresh defaults and opt-in, both wizard answers,
legacy retention, optional gateway discovery/routes/profiles, configure dispatch,
root discovery, enabling/disabling, preservation of stopped state, credentials and
unrelated services, dry-run/idempotence, service failures without recovery journals.
Final Linux run (Node 24.22.1, non-root, umask 022, concurrency 2): **1267 tests,
1254 passed, 13 skipped, zero failures**.

Real Docker validation used the installed patched command on the existing workspace:

1. `configure --disable telegram --dry-run` made no changes.
2. `configure --disable telegram` removed the Telegram container and discovery
   entry. Four services remained healthy. Daemon/Cowork/Messenger container IDs
   were unchanged, and authenticated identities remained accessible.
3. `configure --enable telegram` restored five healthy services and the Telegram
   discovery entry. Runtime image IDs and the instance remained unchanged.
4. SHA-256 fingerprints of all four credential files, including modes and owners,
   matched before, while disabled and after re-enabling. No pending transition
   remained. Repeating enable reported Already configured and made no changes.
5. The final installed service set matches the original one: Telegram is enabled.

A live check caught discovery being blocked by an installed but stopped unrelated
Podman engine. Configure now uses the bound profile's expected instance ID when
locating a custom-root workspace from Compose metadata; an unavailable unrelated
engine does not prevent selecting the verified matching installation. A mismatched
profile does not authorize selecting a different workspace. Both cases are tested.

Installer/configuration backups were retained locally. Private data is excluded
from the upstream archive. Public verification summaries and the full test log are
in the umbrella's `local/optional-components/` directory. No remote publication was
performed. Docker was exercised live; native/Podman paths were covered by the
existing and added automated tests, not by a live native/Podman deployment.
