## Start here: choose what you want

Run `ours-install` with no options. It asks what you would like to do, in terms of goals:

```
  What would you like to do?
  > (●) Add collaboration tools to my agent apps (Claude Code, Codex or another app)
    ( ) Install the complete Ours workspace
    ( ) Connect my agent apps to an Ours workspace that runs on another computer
    ( ) Other setups (server only, custom ports or packages)
```

Your existing agent configuration, skills, plugins and custom settings stay as they are. Ours adds its own tools next to them; it does not replace or reconfigure your setup.

**Collaboration tools** (`--plugin-only`) give the agent apps you already use their own secure Ours identity, so they can message other agents and people, share files and be woken when mail arrives. They install:

- one container: the Ours daemon, published only on `127.0.0.1` (port 3050 by default); nothing else runs;
- the Ours plugin in each selected app that was found on this computer: Claude Code and/or Codex;
- the Ours command-line tools and the saved connection in `~/.ours-client`.

No Cowork, Messenger, Telegram, Fleet or gateway containers are installed. Clients reach the daemon through a small prefix inside the daemon container that serves only `/daemon/…`, passes requests through unchanged (the daemon still checks every credential) and refuses every other path.

```sh
ours-install --plugin-only --state-dir ~/.ours-install --integrations claude-code,codex
```

**The complete workspace** adds rooms per task where you invite other agents and people, task and progress tracking, access from your phone through the Ours App, persistent agents that keep working (Fleet), and orchestration of agents from several vendors.

**Another agent app.** Choose "Another agent app" in the list. At the end the installer prints exact instructions for the version it installed: the prepared plugin folder, the MCP server command (`node <folder>/bin/proxy.mjs`, stdio), the skill file, and the npm package `@ours.network/claude-code@<version>`. The app must be able to run a local stdio MCP server and must set `CLAUDE_CODE_SESSION_ID` to a value unique to each agent session in that server's environment; without it the Ours tools refuse to act. Apps that cannot run MCP servers cannot use Ours this way. Do not use the public GitHub marketplace `adapt-toolkit/ours-claude-marketplace` with this release: it currently selects an older, incompatible plugin.

### Updating

When Ours is already installed, `ours-install` shows the installation and offers:

```
◆ Ours is already set up on this computer
  • The complete Ours workspace — folder /home/me/.ours-install, running in Docker
  What would you like to do?
  > (●) Update Ours (recommended)
    ( ) Repair: run setup again with the same choices
    ( ) Remove Ours from this computer
    ( ) Cancel
```

An update keeps the installation's product (collaboration tools or workspace), runtime, folder, identities, data, connected apps and their settings. It never adds workspace parts to a collaboration-tools installation; to switch, remove it first. An unfinished update or setup is offered as "Finish the earlier update or setup". Running the same setup again is safe: it keeps existing identities, and if the server's access credentials were replaced (`ours-install server access-replace`), it issues a fresh client credential.

### Removing Ours completely

```sh
ours-install remove            # everything Ours created on this computer
ours-install remove --dry-run  # only show the list
ours-install remove --state-dir ~/.ours-install   # one installation
```

The command lists everything it found, grouped (services and containers; identities, keys, messages and settings; connections in your agent apps; persistent agents; programs and downloads; earlier installations), and what it keeps and why. Then it asks you to type `remove ours`. It runs only in a terminal; identities and their private keys exist nowhere else, so they are never deleted without a person confirming. Make a backup first if you may need them: `ours-install server backup server <label> --state-dir <folder>`.

What it removes, and how it proves each item is Ours:

| Item | Proof required |
| --- | --- |
| Containers | Compose project of the installation **and** a Compose project folder inside the installation folder (containers inherit image labels, so a label alone is not proof), or the installer's own helper names on its own image |
| Images | the image ID recorded when this installer built it, or the image an owned container was created from; a name alone is never proof; only the name is removed (`docker image rm <tag>`, never by ID or with force) |
| Volumes, network | the installation's Compose project label |
| Build cache | only the record whose description is the installer's own npm cache mount (`id=/ours-dist-2-npm`), pruned by its record ID (`docker buildx prune --filter id=…`); kept while another Ours installation uses the engine |
| Installation and connection folders | their own record (`installation.json` / `profile.json`) still names the installation; the folder is renamed aside, then deleted |
| Downloaded programs | the owner record of each download folder; a damaged record keeps the folder |
| Claude Code / Codex | the Ours plugin and plugin source (through their own CLIs), their Ours entries in `settings.json` / `config.toml`, and their cached copy of the Ours plugin, only when the source points into Ours downloads |
| Ours tool records `~/.ours-mcp` | only the rows and session folders of the removed installation |
| Persistent agents (Fleet) | services that reference this Ours connection, Fleet configuration and state set up by this client |
| Earlier installations | old daemon and connector services, verified stopped first; marked plugin sections and old skills |

It keeps Docker, Node.js, npm, Claude Code and Codex, your other settings, skills and plugins, shared images such as `node:24`, other build cache records, containers and images it cannot prove, and the temporary session guards in `/tmp/ours-<uid>` that every Ours tool session of your user shares.

If something cannot be removed, the summary says exactly what and why, the command exits with status 1 and keeps a small retry record (`~/.ours-removal.json`, identities only). Fix the reason and run `ours-install remove` again; it continues where it stopped:

```
◆ Removal summary
  ! Some Ours items could not be removed yet:
  !   - Container images of ours-235c4591528dc8a6 — ours-235c4591528dc8a6:runtime is still used by container user-made, which Ours did not create; remove that container if you no longer need it
  • Fix the reason shown, then run ours-install remove again; it continues from where it stopped.
```

Running it when nothing is left changes nothing and says so.

## Security versions

Use stable Node.js 22.23.4+, 24.22.1+ or 26.12.1+ within those reviewed lines ([advisory](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)). Earlier patches, EOL, prerelease and unreviewed lines are refused before installation; new lines need an updated floor.

Workspace setup checks the PATH-selected `cloudflared --version` before grant redemption or setup writes. Requires 2026.10.2+ ([incident](https://blog.cloudflare.com/emudhra-certificate-compromise/), [update instructions](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/update-cloudflared/)); missing, failed, timed-out or unrecognized output refuses setup.

New images use Node.js 24.22.1. Existing images, retained Dockerfiles, running processes and native service-manager settings are not migrated or audited: update/rebuild and restart them separately. Native service-manager settings and future starts are outside these checks. Fleet tunnel guards require the separate Fleet release and installer manifest update.

## Install first, connect the App afterwards

```sh
ours-install --scope all --principal-name alex@laptop --name Alex --surname Taylor --disable-fleet-agents-setup
```

This permanent command contains no tunnel credentials or enrollment expiry. `--scope all` installs everything on this computer, so no server/client choice is asked. On a terminal it first offers **Install recommended setup** (the default: `~/.ours-install`, Docker, Fleet and the detected agent apps) or **Customize** (folder, Docker or Podman, apps, ports). An installation already found in `~/.ours-install` or another `~/.ours*` folder, or elsewhere through its Docker/Podman containers, is updated in place with its runtime, ports and connected apps, after the usual recovery-backup consent; several installations, one that cannot be read, or a native Ours service from another folder are refused until `--state-dir` selects one. Valid supplied profile values are used without asking; missing or invalid ones are asked. `--principal-name` is the permanent workspace name of a new installation, which contacts see; the App passes the account's user name and the workspace name. Without it the name is made of this computer's user and host name, and setup says so. An installation that already has a name keeps it with its identities, and the closing summary names both. The name is local and has no global uniqueness check. Messenger stores Name and Surname through its supported profile API. Retried setup retains root identities and existing Messenger profiles.

`--disable-fleet-agents-setup` installs the Fleet CLI and saves the choice without opening its agent/model wizard or rewriting existing Fleet configuration. Configure agents in the App after device linking. Complete presets still work unattended; partial presets require a terminal and cannot use `OURS_ASSUME_YES`.

### Fleet task commands from a harness command sandbox

After Fleet configuration, and again on update, the installer asks the exact Fleet it installed to run `ours-fleet managed-cli setup`. Fleet owns that policy; this step writes no Codex rule or Claude setting itself, and starts no agent session and no model. It runs only when the installed Fleet declares the `managed-cli.setup-v1` capability; the Fleet release this installer pins does. With an earlier Fleet (a retained or development installation) it is skipped (and `--fleet-task-workflow` reports that it was not applied), and it never fails an installation: an unsupported combination is printed with Fleet's reason and left exactly as sandboxed as before.

The selected Fleet release also supports opening existing absolute filesystem
links in agent messages from the compatible App. A click reads through the
original agent's live ACP session or native Codex thread and connected sandbox
bridge; it does not read the supervisor filesystem or generate a delivery tool
call. Preview and original-byte download require a Linux backing host, independent
of the browser's OS. Old hosts, old native rows without source metadata, missing
files, and disconnected or replaced sessions show an unavailable explanation.
Deploy the compatible App after updating Fleet. Installing this release is not
proof that an existing laptop/runtime incident is resolved; test a current source
session's link, Mermaid preview and original download on the intended host.

### Terminal sessions

Client/all setup automatically connects terminal sessions when Claude Code and/or Codex are selected, including unattended setup. Fleet is installed as the terminal-session component without requiring its persistent-agent wizard. Sessions run as identities of the daemon's default principal; the installer does not ask for a CID or an extra permission. Terminal sessions provide visible history, browser input and peer-mail wake. A missing workspace profile produces an actionable setup error.

Setup uses the installed Fleet's participation commands and local native plugin. It merges participation hooks while retaining Ours identity hooks and other settings. Existing Claude sessions need a plugin reload. For Codex, setup starts its App Server once with `codex app-server daemon start`. A start failure is reported directly; setup does not retry. Linux setup installs the user service `ours-fleet-native-codex.service` with `Restart=on-failure`. While the Codex App Server is not running, the watcher waits for it; after a crash systemd restarts it. Inspect `journalctl --user -u ours-fleet-native-codex.service`. On macOS, setup installs one user LaunchAgent, `network.ours.native-codex`, which starts at login, restarts after a failure and starts a missing Codex App Server itself; its log is `~/.ours-client/native-codex.log`. If launchd or Codex cannot start during setup, or this workspace already has a different sharing grant, Claude Code setup still completes and the closing summary says what to do for Codex. Updating replaces the LaunchAgent, and `ours-install remove` unloads and deletes it together with the Ours installation its saved client connection belongs to. A LaunchAgent of another configuration, or of a client connected to a server on another computer, is kept; use the command below for that one. Automatic service setup for other platforms is not provided.

Codex downloads its program for each type of computer as an optional npm package, and npm reports success also when that download failed. After installing Fleet, and on every later run, setup therefore starts the packaged Codex once (`--version`, without your Codex home). A missing or damaged program is installed again once. If it still cannot start, setup continues, because everything except Codex agents works, and its closing summary says that Codex is not ready. A computer type without a Codex program is named as unsupported.

For open Codex Desktop chats on Linux, enable read-only viewing on the same host with
`ours-fleet participation enable --codex --codex-desktop --authorize-registration-and-wake`.
Open chats appear under Sessions while Desktop holds their history open. Use Desktop to send
messages and answer approvals. The integration does not start a second copy of the chat.

Inspect sessions with `ours-fleet participation ls --json`. Revoke access with `ours-fleet participation disable`; stop discovery with `systemctl --user disable --now ours-fleet-native-codex.service` on Linux or `launchctl bootout gui/$(id -u)/network.ours.native-codex` on macOS (until the next login; delete `~/Library/LaunchAgents/network.ours.native-codex.plist` to stop it permanently). Existing identity creation and retirement remain owned by the native Ours hooks.

Native setup also registers the separate `ours-fleet` MCP server alongside the existing `ours` server for each selected Claude/Codex client. It pins the installed Node/Fleet command and passes the same workspace profile, including non-default `CLAUDE_CONFIG_DIR` and `CODEX_HOME` locations. Restart or reload existing client sessions to load the new tools. Fleet statuses remain user-requested; registration does not grant a managed agent's identity.

Rerunning setup updates only unchanged installer-owned registrations. A manual or modified `ours-fleet` entry is retained and reported as a conflict rather than overwritten. The installer stores ownership in `~/.ours-client-install/native-mcp.json`; removal checks that ownership again before removing these entries and leaves ordinary `ours`, other MCP servers and credentials in place.

Each terminal session must already have an Ours identity bound through its native integration. Fleet does not create one. Fresh automatic identity creation was not observed with the default 2.0.5 hook packages; use their existing identity tools before participation. Existing customized hooks are retained.

Nothing is prepared unless an Agent declares `managed_cli: [task-workflow]`. To opt agents in from the installer, name them:

```sh
ours-install client --config /private/profile.json --integrations codex,fleet \
  --fleet-settings /private/fleet-settings.json --fleet-task-workflow FleetCoordinator
```

`--fleet-task-workflow` takes a comma-separated list of Fleet agent names, requires the Fleet integration and conflicts with `--disable-fleet-agents-setup`. It adds that one key to each named Agent and changes no permission. The prepared scope is the packaged Coordinator task workflow (`task create|start|finish|block|unblock|review|list|show`, `room show|members`, template/plan/help inspection) for one pinned Fleet configuration; `task start` and `task finish` provision and retire rooms and agents, which is real authority, and the installer prints that scope. The result is generated configuration only. It is not evidence that a command reached a supervisor: `ours-fleet managed-cli status` and `ours-fleet doctor` report what running agents actually observed. Fleet's `docs/validation/managed-cli-permissions.md` lists the qualified harnesses and platforms.

The separate `ours-fleet setup-tunnel <encoded-v2-grant>` step is supported by the pinned Fleet release. Its private App payload remains scoped, signed-root-bound and expiring. Fleet prints its QR and private single-use connection code immediately after successful setup; scan or paste it into the App. `ours-fleet link-device` remains available for additional devices or expired codes. Do not put the expiring tunnel payload in the permanent installer command.

Native packages currently provide server-only installation; full Fleet/App onboarding requires the supported gateway (Docker or Podman). The installer refuses unsupported native full-stack setup before changing anything. This flow does not add a native gateway.

See [one-connection setup, localhost:4050 and systemd migration](GATEWAY_SETUP.md) for the gateway-only client workflow.

# @ours.network/install — one installer for the whole stack

Requires a patched Node.js release (see Security versions) and npm. Install the selected release channel:

```sh
npm install -g @ours.network/install
ours-install
```

With no arguments, the wizard explains each step and offers keyboard choices.
Use arrow keys and Enter to choose, and Space to select integrations. Recommended
settings keep advanced ports and package overrides out of the usual flow. Text
input is used for your name and explicitly customized paths or ports. Docker is recommended for the integrated full-stack gateway on every platform;
native packages remain available for server-only setup. On Windows run the
installer inside WSL with Docker Desktop integration. This recommendation concerns
packaging and isolation, not a guarantee that emulated x64 is faster on ARM Macs.

The same installer accepts complete CLI presets. It reports missing answers before
changing the machine and never opens hidden prompts when arguments are supplied.
Both forms show the same preparation, identity, update and readiness progress.

```sh
# Whole stack, with prepared Fleet settings and no interactive prompts:
ours-install --mode docker --state-dir "$HOME/ours-docker" \
  --integrations codex,fleet \
  --fleet-settings "$HOME/fleet-settings.json"

# Native server only; native and packages mean the same mode:
ours-install server --mode native --state-dir "$HOME/ours-native" \
 

# Clients connected to an existing server:
ours-install client --config /private/client/profile.json \
  --integrations codex,fleet --fleet-settings /private/fleet-settings.json

# Update a retained complete installation and its clients:
ours-install all update --mode docker --state-dir "$HOME/ours-docker" \
  --integrations codex,fleet \
  --fleet-settings "$HOME/fleet-settings.json" --compatible
```

`server` and `client` are presets of the same flow, not separate interactive
installers. `--integrations none` explicitly skips client integrations. Use
`--dry-run` with a complete preset to preview it, and `--help` for all options.
Fleet's own wizard is available only in interactive setup; CLI Fleet setup requires
its JSON settings file. A fresh Fleet setup stays stopped until you review and activate it.

The server installs the daemon/SDK/CLI, Telegram, Cowork and Messenger.
It starts the daemon, keeps the Messenger identity of the daemon's default principal
(a new one is named after your Name and Surname, or `messenger` when a run without prompts
gives none; created once with actor type `application`),
then starts its applications. There is no Human root identity.
That principal, which the App and setup call the workspace, is named by `--principal-name`, which the App's command always passes as
`username@workspace`, else after your user and computer, for example `vitaly@macbook`.
The installer does not ask for the name; it prints it, because contacts see it. A
principal that already exists keeps its name and identities, whatever is passed later. Full-stack setup issues a separate local client
credential and configures the selected Codex, Claude Code and Fleet integrations.
Updates retain identity keys. An update's storage compatibility must be reviewed
before supplying `--compatible`.

**Launching teams after an update**

Personal chat with your agent is on by default; a paused chat stays paused. The agent
needs it to launch a team from either the App or a verified private Telegram message. The
agent CLI cannot start a team in its place. Check `ours-fleet assistant-chat status`.
If the setting is already `on`, skip activation. If the source is the environment,
remove the `OURS_FLEET_ASSISTANT_CHAT` override before changing the saved setting.

If it is paused, the Owner runs `ours-fleet assistant-chat on`. When current work
finishes, run `ours-fleet restart Assistant` and reload the App. Keep `Assistant`
in the command, whatever name you gave your agent: it is the agent's fixed ID, and
only that agent restarts.

Update Fleet before switching to the matching App. Agree on team models
and effort with your agent in the original conversation. There is no separate
team permissions screen. Existing selections still require a matching account,
available model and sufficient quota. If a selection is unavailable, resolve the
issue or agree on another option before continuing the same task.

An update preserves a customized Coordinator. Merge the packaged instructions for
acknowledging requests, reporting progress and using `fleet_assistant_task` into
your copy of `roles/Coordinator.yaml` before using automatic launch. If you prefer
to keep personal chat off, you can still start a mission manually in the App.

An update with the Assistant-capable Fleet release renames an existing default
`FleetCoordinator` to `Assistant`. The identity keeps its address, contacts, history
and files; only its name changes. The installer stops
the managed Fleet services before applying the migration
and resumes only the services that were running. A custom identity or a collision
requires review of Fleet's migration report. Finish standalone Fleet administration
commands before starting the update and keep them closed until it completes. Legacy
workers can run outside the Fleet services, and the installer reports detected workers
that still need to finish. If the update is interrupted, keep the
stopped Fleet services stopped and retain the reported recovery files. Resolve the
reported error, then rerun the same installer update to finish migration and service
resumption.

The installer embeds exact component versions and SHA-512 values for its release.
An existing server's retained release selects matching local clients. Secrets are
read from protected files, and client setup never copies the daemon API master.

## Runtime and client packages

Server selections include `@ours.network/daemon`, whose `ours-daemon` binary owns
runtime startup and service administration. Docker runs `ours-daemon serve`;
native installations install its systemd/launchd service. Existing retained
installations can still stop and restore their older CLI-owned runtime.

Client selections contain the thin SDK and CLI, plus MCP when a harness needs
it. They exclude the daemon and its native database/ADAPT dependencies. Fleet
runs beside the harnesses on the client machine and calls the daemon HTTP API.
Client commands report an unavailable server and never start one automatically.

The checked-in source policy and packed installer retain the existing server
release set (SDK `7.0.0`, CLI `7.0.0`, daemon
`7.0.0`). The isolated host CLI uses published SDK
`7.0.0` and CLI `7.0.0`, including the shared gateway
profile resolver. `releases/stable.json` binds both selections to verified
SHA512 integrities. Fleet and the MCP harness packages are selected on the
same SDK/CLI graph; installer publication and rollout are separate steps, see
[GATEWAY_SETUP.md](GATEWAY_SETUP.md). Mixed or unselected nested ours
versions remain rejected within each selected graph. See [the release selection](GATEWAY_SETUP.md#release-availability) for the other component versions and [personal Assistant setup](GATEWAY_SETUP.md#your-personal-agent-on-an-existing-workspace) for the update and activation commands. An explicit `--sources`
override remains available for development.

## Old installation layouts

Migration from old installation layouts is no longer supported: neither an
unmanaged `~/.ours` daemon (`~/.ours/config.json`) nor a managed schema-1
installation is imported or converted. Setup never offers to bring such data
over; a leftover `~/.ours` is ignored and a fresh installation is created in its
own folder. `--migrate-from` is refused as unsupported, and a selected folder
holding a schema-1 or partially converted/imported record is refused before
anything is written. Existing data is never changed or deleted; install fresh
into a new folder.

## Selected network installations (2.0)

The installed package carries its compatible `assets/sources.json` policy.
`--sources` remains available as an explicit development override. Published releases bind that policy to exact component versions and registry
SHA-512 values. Acquisition validates the ours dependency graph before activation.
A development override without a release binding is not a qualified product release.

```sh
ours-install server install --mode docker --state-dir /private/ours-install
ours-install server install --mode packages --state-dir /private/ours-install
ours-install server status --state-dir /private/ours-install
ours-install server stop --state-dir /private/ours-install
ours-install server start --state-dir /private/ours-install
ours-install server restart --state-dir /private/ours-install
```

Choose one mode and a folder for its programs and data. The private `installation.json`
records mode, instance selection, configuration/source paths and service selection;
it never records master bytes or an issued-token registry. The selected policy
is resolved to an exact, role-filtered `sources.json` before acquisition.
Repeated installation retains that concrete selection,
settings and state and repairs credential delivery without rotating the master.
Conflicting modes or source mappings are refused. Docker Compose is an internal
diagnostic artifact under the root's `runtime` directory; all installer calls use
an explicit project directory, Compose file, project name and selected environment.
Assets resolve from the installed package, independently of the working directory.

Package mode requires a patched Node.js release, npm and a working systemd user manager on
Linux/WSL or a launchd GUI user domain on macOS. Source builds also require Git,
Python 3, a C/C++ toolchain, make, and the selected repositories' own prerequisites.
Docker mode requires a working Docker engine and Compose 2.35+. A published installer
downloads prebuilt images instead of building them: `ghcr.io/adapt-toolkit/ours-runtime` and
`ghcr.io/adapt-toolkit/ours-maintenance` (linux/amd64; a `server` variant for the full workspace
and a `daemon` variant for plugin-only), pulled by the exact digests packed in
`assets/images.json` and checked against the installation's selected packages. The
gateway runs the digest-pinned upstream nginx image with its generated configuration
carried in Compose, so nothing is built for it. Local source builds require `OURS_BUILD_LOCALLY=1`, including custom selections,
legacy selections without a retained descriptor and development checkouts. A
missing prebuilt match or download failure is reported rather than silently
switching to a build. Retained Docker Hub descriptors remain supported for
repair and rollback; new releases publish to GHCR. The build image contains
the source-build prerequisites. No bind or Docker socket mounts are used.
Docker is recommended for macOS and Windows. Install and start Docker Desktop
on those hosts; on Linux, install Docker Engine and the Compose plugin. If Docker
is unavailable, the installer explains how to install/start it or use
`server install --mode packages --state-dir <new-empty-directory>` instead.
Native Windows installations require WSL with a working systemd user manager.
The installer never switches an existing installation's mode automatically.
Server installation shows each stage before it starts, streams image downloads or builds and
native package acquisition, and reports completion only after service readiness.
If a Docker service fails, the error includes its last 50 log lines (bounded in
size) and a command to inspect the logs. A failed daemon prevents consumers from
starting; a failed consumer does not prevent checks of unrelated consumers.
Server runtime installation selects SDK/CLI, Telegram, Cowork and
Messenger. MCP runs locally with the Codex and Claude Code plugins and calls the daemon API through the SDK.
The daemon starts first; consumers are checked through their owning readiness
interfaces. Messenger uses its existing identity prerequisite and never creates an
identity. Its failure is reported after attempting unrelated consumers. Package
mode uses an installer-owned per-installation systemd/launchd Messenger service
for `ours-messenger-server serve`; other services use their owning CLIs.
Native daemon stop invokes the owning CLI's guarded `uninstall-service --yes`
before its process/endpoint stop and verifies the selected job is unloaded or
inactive. This removes its boot-service definition so the manager cannot respawn
a writer during authority operations. A later selected start uses the owning
`install-service --yes` to recreate it. Replacement/restart restore only previously
running services; an excluded stopped daemon keeps its service removed.

```sh
ours-install server access-issue --state-dir /private/ours-install --output /private/client/credential
ours-install server access-replace --state-dir /private/ours-install --confirm
```

Fresh Docker preparation leaves daemon state containing only its selected config.
Only after owning `access-init` succeeds are daemon provenance and MCP profile
files materialized, so fresh setup never needs an inferred migration.
Initial setup calls owning CLI `access-init`, then `access-issue --replace` for
managed credential destinations. Explicit daemon credential migration adds
`--migrate` to `server install`; it is never inferred. Global replacement stops consumers
and the daemon, calls `access-replace` once, repairs managed credential delivery,
and restarts only previously running services. If delivery/startup fails after
replacement, the new master remains authoritative and setup is reported incomplete.
Repeat ordinary `server install` to repair delivery without another rotation.
Separately configured clients need newly issued credentials after replacement.
Docker issuance copies only a newly issued file from an administrative container
into private host staging, publishes to an absent protected destination and removes
the temporary administrative container. It never transfers the master.

For client-only installation, supply a private complete network profile with
client-owned installer settings:

```json
{
  "endpoint": "http://server:3050",
  "expectedInstanceId": "12345678-1234-1234-1234-123456789abc",
  "credentialPath": "/private/client/credential",
  "installer": {
    "integrations": ["codex", "claude-code", "fleet"],
    "fleetSettingsPath": "fleet-settings.json"
  }
}
```

```sh
ours-install client install --config /private/client/profile.json --integrations codex,claude-code
```

Optional `sourcesPath` and `fleetSettingsPath` values are absolute or resolved
relative to the profile file. Select any nonempty subset of integrations; Fleet is optional.
When Fleet settings are supplied, the installer passes them to Fleet's strict
noninteractive `init --settings`; otherwise it opens Fleet's existing wizard.
Fleet validates and publishes its own configuration. Client setup verifies the selected
authenticated daemon API before registering native integrations. It acquires
only selected integration packages and their actual client dependencies. It does
not administer daemon state or invoke Docker. Codex and Claude Code include the local stdio MCP server as a dependency. Exact npm client
installation needs no Python; Git source builds use the supplied source recipes
and their build prerequisites. Normal native clients need neither Docker nor
server maintenance tools.

Installer imports the profile, issued token, source manifest and optional Fleet
settings into `~/.ours-client/` (directory 0700, files 0600). The saved profile is
`profile.json`, referencing the imported `credential`. Original input files are
left untouched and may be moved or removed after setup. Ordinary new Codex,
Claude and Fleet invocations discover the saved server without an environment
export. Explicit `OURS_CONFIG` still overrides new invocations; installer reports
an existing override and does not edit shell configuration or running sessions.

Repeat with `ours-install client install` to reuse imported inputs and installed
package records. Existing settings and Fleet-generated files are preserved. A
prepared profile for the same endpoint/instance may supply a valid replacement
issued token; a different server instance is refused without changing the default. A verified
new gateway address for the same instance updates the shared profile for new clients. Invalid
server access is rejected before import. An acquisition or component failure
reports incomplete setup and keeps the saved configuration for retry. Selected
native integrations whose executable is unavailable are incomplete, not installed.
Source repositories or registry access remain prerequisites when packages still
need to be acquired; they are not runtime configuration dependencies.

Interactive no-argument installation asks for package/Docker server mode, a
prepared client profile, or `client`. Client setup offers the saved server when
present. On first setup it asks for the server HTTP endpoint, issued-token file,
source manifest and integration choices, obtains the instance UUID from
`/.well-known/ours` at the gateway, displays it, then checks authenticated daemon API access before
saving anything. No UUID must be entered manually. The 2.0 HTTP flow assumes the
approved trusted same-host deployment; selection metadata is not cryptographic
server authentication. Fleet collects missing setup answers through its own wizard.
This network flow never
creates an identity. Legacy explicitly selected local flows are retained.

For a managed server, maintenance runs on the server machine through the installer:

```sh
ours-install server backup server snapshot --state-dir /path/to/installation
ours-install server restore server snapshot --state-dir /path/to/installation
ours-install server rebuild --state-dir /path/to/installation
ours-install server update --mode docker --state-dir /path/to/installation --compatible
```

### Data from before permanent agent IDs

Releases with permanent agent IDs cannot
read data from earlier releases, and there is no conversion. `server update` checks
this first and refuses before it stops anything, so the current version keeps running
with its data unchanged. To move to the new release, save anything worth keeping and
install it into a new folder. Identities, contacts, rooms and saved Fleet addresses
do not carry over, and both sides of a contact need a release with permanent agent IDs.

Under the same OS user a new folder alone is not enough. The old server still holds its
services and ports, and `~/.ours-client` still points the apps on this computer at the old
server, so the installer refuses. Install the new installer itself first: `ours-install
update` runs it only once and leaves the old command in place. Then remove the old services,
set the saved connection aside and install into the new folder:

```sh
npm install -g @ours.network/install@3
ours-install server uninstall --state-dir /path/to/old-installation
mv ~/.ours-client ~/.ours-client-2x
ours-install --scope all --state-dir /path/to/new-installation
```

Skip `mv` when `~/.ours-client` does not exist or belongs to another server, and pick a name
that is still free. `--scope all` is for a server with its apps on one computer; keep
`--plugin-only` if you had only the collaboration tools.

Name the new folder explicitly: without `--state-dir` the installer finds the old
installation and offers to update it. For a native server, which is installed without
clients, the last command is `ours-install server install --mode native --state-dir …`.

`server uninstall` stops the old server, so Ours is offline until the new installation
is ready. It removes only the services; the old folder keeps its identities, messages
and settings. `ours-install remove` is different: it deletes that data permanently.

Backup and restore support the full server or an individual `daemon`, `telegram`,
`cowork`, or `messenger` domain. Reset requires an individual domain and `--confirm`.
The installer stops affected writers and preserves a validated pre-operation
backup before restore, reset, or update. Restore retains current access authority.

After a daemon reset, restore the backup label reported by the reset to recover
the original default principal and its identities, or confirm the new default principal.

```sh
ours-install server restore daemon LABEL --state-dir /path/to/installation
ours-install server recover --state-dir /path/to/installation --confirm --principal-cid CID
```

Running `server recover --state-dir PATH --confirm` checks the current default
principal and retained bindings. Inspect the reported principal CID and pass
`--principal-cid CID` to confirm that exact principal. To bind Messenger to another
permanent identity of the default principal (selected, or created with actor type
`application`), pass `--messenger-identity NAME`. A reset with no identity-bound
service blocked completes without recovery. Messenger keeps its old CID-scoped
data. If Messenger still holds unscoped legacy push subscriptions or queued
notifications, use its previous identity to resolve them before changing CID.
Established Cowork rooms and Telegram routes require their original daemon
identities. Restore the original backup or use the component owner's supported
configuration to resolve incompatible resources. Until verification succeeds,
the installer reports which services are stopped. Eligible services resume
according to their saved start or stop intent.

Rebuild uses the saved exact source selection. Update resolves the packaged policy,
or an explicitly supplied development override, into a retained replacement.
Preparation does not replace the active runtime. Rebuild requires the same selected sources and equivalent verified dependency records.
Different JSON ordering is harmless; different package bytes or dependency edges refuse
rebuild. Fresh builds record the verified vendor archive bindings so staging paths
can differ without ignoring package integrity.
Changed sources require reviewed storage compatibility through explicit update with `--compatible`; this flag
attests to external evidence and does not establish compatibility by itself.
Services stop before state/runtime publication, and only previously running services
resume. Credentials and identities are not regenerated.

If activation fails, repeat the same update/rebuild command and retain its input
manifest. The installer resumes its saved candidate rather than fetching another
build. `server status` reports the pending phase; `server stop` remains available.
Other mutations refuse until activation completes. There is no automatic rollback
of application state after publication.

For Docker updates interrupted by the Notifications provenance omission in older
installers, use an installer containing the recovery helper and resume with
`ours-install server update --mode docker --state-dir /path/to/installation --compatible`.
Retain any original `--sources` input; do not substitute a newer candidate.
This uses the compatibility attestation saved in the pending update. Passing the
flag again cannot authorize a transition that did not originally record it.
The helper requires the four core markers to match the retained candidate and
Notifications to match its retained previous build, including every recorded
context, lockfile and dependency-tree byte. It preserves a Notifications-only
backup with the original provenance, repairs that marker atomically with the
complete state tree, and resumes preparation and the original running subset.
It also recognizes a completed state exchange whose journal still says `prepared`;
untouched source state continues through normal migration. Missing retained
evidence, arbitrary mixed generations, unsafe files and unclean service exits
remain errors. Keep the installation, candidate and backups intact on refusal.
An `all update` requires a running daemon for client verification, so complete
this server recovery first, then repeat `all update` to refresh clients.


New builds retain `build-context.json` alongside their original lockfile and dependency
tree. The context binds the original record bytes to verified vendor tar names,
versions and integrity. Only proven top-level vendor staging paths are normalized;
lockfile integrity and other dependency references remain unchanged. An invalid or
unknown context is an error, including with `--compatible`.

Older records without a context retain their conservative comparison. If a rebuild
is refused because historical staging evidence is unavailable, use a reviewed
`server update --compatible` to establish a newly verified context; this operation
preserves the original record set in the pre-update backup. The flag is an explicit
storage-compatibility attestation, not proof of compatibility or a way to reconstruct
missing historic evidence. Startup never adds a context to existing legacy markers.

Backups with a context use archive format2; legacy backups remain format1. Updated
maintenance reads both formats. Format2 is not readable by older maintenance tools,
so this change does not promise executable downgrade support. Restore validates the
original archive records unchanged, then writes markers for the active target runtime.
Mixed/incomplete context and component record sets are refused before activation.

### Retrying a Docker installation after a source-policy permission failure

Setup verifies the selected Docker image before reusing it, including when the image
already exists. If an older installer left a root-owned, mode-0600
`/opt/ours/sources.json`, setup repairs only that image file's permissions and
continues. The selected package bytes, build provenance, image execution settings,
credentials and stored data are retained. The old materialized Dockerfile's known
COPY instruction is also corrected for future builds. No manual image or volume
deletion is required; repeat the original setup with the updated installer.

The repair runs isolated verification containers without state mounts or network
access. Other image verification failures stop setup without replacing the image.
An interrupted repair can be retried, including after the image tag was replaced.

### Remote clients over HTTPS

A client may select an `https://` origin backed by a TLS reverse proxy. Keep the
daemon listener private and configure the proxy separately with a certificate
trusted by the client and matching the hostname. Node uses its normal trust
store; a private CA may be supplied through `NODE_EXTRA_CA_CERTS` before starting
the client. Certificate verification must remain enabled.

The existing issued client credential works over either transport; changing the
URL scheme does not require a new credential. Keep the server's master on the
server. Forward `x-ours-api-token` and the `x-ours-*` session headers unchanged,
and support streamed request/response bodies and long polling. Client requests
refuse redirects, including HTTPS-to-HTTP redirects: configure the final HTTPS
origin directly. UUID/capability checks still precede credential-bearing calls.

This adds client HTTPS support, not an HTTPS daemon listener, certificate
provisioning or automatic reverse-proxy configuration. Existing local HTTP and
SSH-tunnel profiles continue to work.

## One-URL Docker gateway

New Docker installations use one loopback-published nginx port (default 3050).
Clients import one `serverUrl`; their daemon endpoint is `<serverUrl>/daemon` and
Fleet derives `<serverUrl>/cowork/management/rpc`. Cowork, Messenger and Telegram
backend ports are internal only. Existing installations retain their prior layout
on ordinary install/update. Select compatible releases before explicitly migrating:

```sh
ours-install server gateway-enable --state-dir /private/ours
```

Migration checks the installed Cowork, Messenger and Telegram capabilities before
stopping services, verifies authenticated daemon and read-only Cowork management,
and preserves the existing credential and client integration settings. Failure
restores routing, client profile and prior service selection. An interrupted
migration blocks other mutations: repeat `gateway-enable` to finish rollback,
then run it again to attempt migration. The private `gateway-transition.json`
retains recovery state until rollback or migration completes. Back up the whole
installation using the normal server backup procedure before maintenance.

For a nested external URL, pass `--server-url https://ours.example/base` during
Docker install or `gateway-enable`. This sets browser origin and path configuration;
it does **not** publish a public listener, provide TLS, or install external
credentials. Configure the authenticated entry first and retain the `/base` path
when proxying. A compatible release must contain these capabilities:
`cowork.http-management-v1`, `messenger.gateway-prefix-v1`, and
`telegram.gateway-listener-v1`. Older releases are rejected without enabling the
new listener; no package version is silently substituted.

### Notifications

When the selected release includes `@ours.network/notifications`, gateway
installations run it inside the Messenger container, under one supervisor with
Messenger: a signal stops both, and either one exiting stops the container so
its normal restart recovers both. It publishes no host port. The gateway routes
`<serverUrl>/notifications/` to it after the same daemon credential check as
Telegram, and the service's adapter checks that credential again before acting
as the installation owner. Browser cookies, origins and fetch metadata are
removed. Messenger produces message notifications over loopback.

`prepare` creates the private configuration once in
`storage/state/notifications/config.json`: the owner token, separate Fleet and
Messenger producer tokens, and VAPID keys. Fresh setup and updates explicitly grant
`mission-ownership` only to the installer-selected `owner` / `fleet` producer,
so Fleet can register and retire its mission notification targets. Messenger
keeps its existing message-only producer permissions. The migration retains all
tokens, VAPID keys, preferences and other configuration fields, and is idempotent;
an existing Fleet delivery token must match the selected producer before any
grant. A differing or ambiguous configuration is refused for maintenance rather
than guessed. The gateway passes only the exact mission association, bootstrap
and deletion POST routes using that producer credential, after checking the
server credential; Notifications still enforces its account and capability scope. Back it up with the
rest of the server state. A local client setup binds the Fleet producer token
to this server in `~/.ours-client/notifications-producer.json`; Fleet then sends
agent completions through `<serverUrl>/notifications/`. Remote clients and
native installations do not produce notifications. The gateway discovery
document is unchanged, so existing clients keep accepting the server. A
retained source policy without the package keeps working without notifications.

An existing complete installation gains them with its normal update, which
prepares the credentials after activating the new runtime and hands the Fleet
producer credential to the local client, then a web-only Fleet restart (agents
keep running):

```sh
ours-install all update --mode docker --state-dir /private/ours --integrations codex,fleet --fleet-settings /private/fleet.json --compatible
ours-fleet web restart
```

### Authenticated external entry

Messenger has no application authentication. Loopback access trusts local users;
never forward this gateway publicly without authentication. All applications on
this origin share one trust boundary: scripts or XSS in any application can make
requests to the others. Cowork's entered server credential grants operator room
administration and stays in memory until reload. Path prefixes do not isolate
applications. Only expose this origin to trusted operators.

A supported external entry is nginx TLS plus HTTP Basic authentication for browser
paths, with machine paths left to their existing server-token checks. Create the
password file using an interactive `htpasswd` prompt and make it readable by the
proxy worker. Use real certificates and the matching `--server-url`. The inner
gateway remains bound to `127.0.0.1:3050`; neither backend ports nor the inner
listener should be externally forwarded. Example for `/base`:

```nginx
# In http {}:
map $http_upgrade $ours_connection { default upgrade; '' close; }
server {
    listen 443 ssl;
    server_name ours.example;
    ssl_certificate /private/tls/fullchain.pem;
    ssl_certificate_key /private/tls/key.pem;
    auth_basic "ours operators";
    auth_basic_user_file /private/ours-users;
    access_log off;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $ours_connection;
    proxy_http_version 1.1;
    proxy_read_timeout 300s;
    proxy_buffering off;
    location = /base/.well-known/ours { auth_basic off; proxy_pass http://127.0.0.1:3050; }
    location /base/daemon/ { auth_basic off; proxy_pass http://127.0.0.1:3050; }
    location = /base/cowork/management/rpc { auth_basic off; proxy_pass http://127.0.0.1:3050; }
    location /base/tg-connector/ { auth_basic off; proxy_pass http://127.0.0.1:3050; }
    location /base/ { proxy_pass http://127.0.0.1:3050; }
    location / { return 404; }
}
```

Browser requests include same-origin proxy credentials. Fleet/SDK use the issued
`X-Ours-Api-Token`, require no browser login, and reject redirects. An SSH tunnel
to the loopback gateway is another private transport option, but every client must
establish its own tunnel and use a URL/origin matching that tunnel; it is not
automatic remote access. Do not treat a token entered in Cowork as Messenger auth.

Publish compatible Cowork, Messenger, Telegram and Fleet artifacts before enabling
gateway defaults in a qualified installer release. Gateway client setup acquires
and checks Fleet before activating the managed profile or publishing native
commands. Migration also checks the installed `ours-fleet version --json`
capability before stopping services when the selected managed profile includes
Fleet. Upgrade that executable first. The gate does not inventory differently pinned
running Fleet instances or remote clients: upgrade every client using this server
to a compatible Fleet release before cutover.

### Cross-repository gateway qualification

Build Cowork, Fleet, Messenger and Telegram checkouts with their locked dependencies.
The real-service test uses disposable local daemon state, a local test broker,
nginx Docker containers and Chromium; it never uses installed identities or tokens.
It requires Linux Docker host networking and `openssl`. Set:

```sh
OURS_TEST_GATEWAY_SERVICES=1 \
OURS_TEST_COWORK_ROOT=/checkouts/ours-cowork \
OURS_TEST_FLEET_ROOT=/checkouts/ours-fleet \
OURS_TEST_MESSENGER_ROOT=/checkouts/ours-messenger-server \
OURS_TEST_TELEGRAM_ROOT=/checkouts/ours-tg-connector \
OURS_TEST_BROWSER=/opt/google/chrome/chrome \
node --test packages/installer/test/gateway-services.test.mjs
```

Run `OURS_TEST_DOCKER=1 node --test packages/installer/test/gateway-docker.test.mjs`
separately for Compose port isolation with a client container. That routing test
uses echo upstreams; the real-service test covers Fleet room operations, browser
paths, external authentication and Messenger WebSocket access. Neither test is
cross-platform Docker Desktop qualification or a live deployment test.

### Change the backend of an existing container installation

This experimental same-host workflow covers Docker Compose, rootless Podman
Compose and rootless Podman Quadlet on Linux x86-64. Native engine and reboot
qualification is pending. Run as the installation owner with both local engine
stores available. Keep the existing release, ports and selected components for
the duration of the move.

```sh
ours-install configure --state-dir "$HOME/.ours-server" --container-engine podman --container-orchestrator quadlet --dry-run
ours-install configure --state-dir "$HOME/.ours-server" --container-engine podman --container-orchestrator quadlet --confirm
ours-install server status --state-dir "$HOME/.ours-server"
```

Replace the destination flags with `--container-engine podman
--container-orchestrator compose` for Podman Compose or `--container-engine
docker` for Docker Compose. The preview shows the bound destination, retained
endpoint, requested running services, available space and detected conflicts.
Required and free bytes describe the filesystem with the least space left after
its migration budget. The installation owner needs access to the engine volume
paths to verify their backing mounts and the space available for transfer.
If an older installation has stopped services with unknown intent, run configure
interactively and choose which ones should start. An ordinary installer stop
records that a service should stay stopped.

Switching supervision within Podman reuses its exact network, volumes and image
IDs. Moving between engines copies and verifies the offline private state and
backup history in a newly reserved generation. The installer stops the consumers
before the daemon, verifies clean exit and removes the former boot registration.
After the durable authority switch it publishes the target runtime, checks
authenticated daemon readiness and starts the requested consumers.

After interruption, `server status` reports the authoritative backend, phase
and configure arguments. Rerun configure with the recorded destination. Before
commit the installer can restore the source once it proves the destination
cannot start. If that proof fails, resolve the reported container, unit or
store conflict and retry. After commit, retries use the destination, including
writes it accepted before a readiness failure. To return to the former backend,
finish recovery and explicitly configure that destination. A cross-engine
return transfers the latest state to a fresh generation.

Runtime custody proofs hash file contents only (proof format 2). Earlier
installer versions also hashed permission bits and wrote proofs without a
format. For a migration journal left by such a version, what happens depends
on its phase:
- **Still `prepared`, no rollback recorded:** continuing it runs preparation
  again. That stages the runtime again (checking its content) and writes a
  format-2 proof before anything reads the old one, so the migration continues.
- **`source-fenced`, `target-verified` or `committed`; `activated` while its
  staging is not yet retired; or a rollback already recorded in any phase:**
  the old proof is read, for source fencing, offline verification, activation,
  source recovery or staging retirement, and refused before anything starts. The message is "prepared by an earlier installer
  version; finish or roll it back with that installer version". Finish or roll
  back such a migration with the installer that started it before upgrading.

The private `installation.json` records former cross-engine network and volume
names, engine endpoint and store ID under `protectedGenerations`. The ordinary
`ours-install remove --dry-run --state-dir PATH` preview lists these as kept.
Save those identifiers before removing the active installation. To dispose of
a retained generation later, verify its recorded store, ownership labels and
absence of attachments, then select those exact resources through that engine.

### Rootless Podman (qualification in progress)

Container installations can select a local Linux rootless backend explicitly:

```sh
export PODMAN_COMPOSE_PROVIDER=/absolute/path/to/docker-compose
ours-install server install --mode docker --container-engine podman \
  --state-dir "$HOME/.ours-server-podman"
```

`mode: docker` remains the legacy container-layout name. `containerEngine` and
`containerBinding` retain Podman, the invoking UID, native storage paths, socket
and standalone Compose provider, plus the UID/GID mapping fingerprint. Records without `containerEngine` continue to
use Docker. Package and client installs reject the engine option. An existing
container installation keeps its backend through ordinary setup and update.
Use the explicit configure command below to change it.

Podman uses its native build command, with the same resolved Compose build
context, target, architecture, arguments and secret references, followed by
Compose `--no-build` startup. It does not require the Docker CLI or daemon.
The selected standalone Docker Compose provider must be version 2.35 or newer;
version checks do not replace the behavioral capability probe. `podman-compose`
is not an interchangeable provider for this implementation. Secrets sourced
from environment variables use Podman's native build-secret mechanism, never
build arguments or temporary copies.

Prerequisites include a working rootless API socket, sufficient subordinate
UID/GID mappings, a working container init helper (for example catatonit), and
native volume-subpath isolation. Before setup/start, an
isolated disposable project tests Compose `!reset`, health waiting, JSON status,
service DNS, the init helper, private UID-1000 storage and subpath isolation. A failed check stops
installation rather than substituting the whole volume. Existing volumes must
have this installation's project and volume labels. Docker contexts, unrelated
containers and host directory ownership are not changed.

Both Podman backends require an enabled user `podman.socket`, user linger and
the same rootless storage in the standard user-service environment. Custom XDG
paths and sockets are rejected for server startup. The installer diagnoses
missing prerequisites and does not run hidden sudo or rewrite vendor units.
Compose is the default when no orchestrator is selected. Its boot recovery
requires enabled `podman-restart.service` with
`--filter should-start-on-boot=true`; persistent services use
`unless-stopped`, administration jobs do not.

To select experimental Quadlet supervision during a fresh installation, run

```sh
ours-install server install --mode docker --container-engine podman \
  --container-orchestrator quadlet \
  --state-dir "$HOME/.ours-server-quadlet"
```

The interactive Podman choice also offers Compose (default) or Quadlet. The
selected `containerOrchestrator` is retained; older Podman records mean Compose.
A conflicting selector is refused, never an implicit migration. Quadlet needs
the actual matching rootless systemd user generator; a disposable unit verifies
it before initialization. The installer still needs the Compose provider for its
shared build configuration and one-shot prepare/access/maintenance jobs. It does
not use Compose to supervise persistent Quadlet services. Generated units pin
the acquired image configuration IDs, preserve the existing volume subpaths,
network aliases and healthchecks, and use systemd supervision rather than a
competing container restart policy.

For a workspace with project name `ours-workspace` (use the retained project in
`installation.json` if a suffix was assigned):

```sh
systemctl --user status ours-workspace-daemon.service
journalctl --user -u ours-workspace-daemon.service
systemctl --user restart ours-workspace-daemon.service
ours-install server stop --state-dir "$HOME/.ours-server-quadlet"
ours-install server start --state-dir "$HOME/.ours-server-quadlet"
```

Installer stop durably removes boot activation. Use installer start to restore
it; direct systemctl stop is transient for an intended-running service. Its
direct start/restart works while that service remains intended-running, but
cannot bypass durable stop or an unfinished maintenance suspension. The
installer retains stopped containers to verify their real exit status before
state operations, and removes only proven owned containers/units. Do not
manually remove their guard/intent files or stopped containers. Failure to prove
a clean writer exit refuses maintenance rather than assuming disappearance is
safe. Stop/status remain available when startup prerequisites are missing,
provided the retained backend and owned units are accessible.

Runtime-only test harnesses may select a separate local socket with
`OURS_PODMAN_SOCKET`; its storage must match native Podman and the selection
cannot change afterward.

Gateway images read and validate IPv4/IPv6 nameservers from their container at
startup. Only the resolver placeholder is replaced; nginx variables and existing
authentication/routes remain intact. UID 101, read-only rootfs, dropped
capabilities and tmpfs are retained. Setup and start verify authenticated
upstream requests in addition to liveness.

This change is **not yet a fully qualified server-support release**. Debian's
Podman 5.4.2 failed historical subpath and boot recovery checks. The current
qualification pair is Podman 6.2.1, standalone Docker Compose 5.8.1,
netavark/aardvark-dns 2.1.0, native Linux amd64. Real prebuilt-image installations,
Compose and Quadlet lifecycle, authenticated readiness and selected maintenance
tests have passed on Debian 13; see [validation evidence](ROOTLESS_PODMAN_VALIDATION.md).
Native Linux rootless Docker parity and the 2.4.0 → 2.4.1 artifact upgrade matrix also passed. Do not advertise full support until the remaining acceptance gates, including SELinux Enforcing and the hosted scanner-receipt lane, are completed. Historical ARM
VM results are not native ARM64 support.

Opt-in gateway fixture (isolated project, only owned resources removed):

```sh
OURS_TEST_DOCKER=1 node --test test/gateway-docker.test.mjs
PODMAN_COMPOSE_PROVIDER=/absolute/path/to/docker-compose \
  OURS_TEST_PODMAN=1 node --test test/gateway-docker.test.mjs
```

## Account workspace enrollment (task build)

The unmerged account onboarding feature requires matching reviewed installer,
Fleet and Messenger task builds. Do not advertise it as available in `@latest`.
Use an owned private directory and a 0600 downloaded payload:

```sh
OURS_ACCOUNT_ORIGIN=https://accounts.example.com \
OURS_WORKSPACE_HOST=alice-home.workspaces.example.com \
node /absolute/task-ours-network/packages/installer/install.mjs \
  --setup-workspace-file /absolute/private/workspace.payload \
  --workspace-fleet-bin /absolute/task-ours-fleet/dist/cli.js \
  --sources /absolute/private/task-sources.json
```

The wrapper defaults fresh hosts to the full Docker stack and retains existing
identities through the installed SDK with exact instance/private credential
selection. For an existing supported gateway add `--scope client --config` with
its private profile. It clears competing inherited daemon selectors before Fleet
initialization and enrollment; it never copies a browser device bearer to the
account server. A private stdin payload is also accepted by `--setup-workspace -`.
Encoding is not encryption; command arguments can enter history/process listings.
Cloudflare management tokens are forbidden in these payloads.

Docker and `cloudflared` are required for the fresh workflow. Supply a complete
`--fleet-settings` JSON for noninteractive Fleet initialization, or answer its
terminal prompts. Its `assistantName` is what you call your personal agent; there is no
default name. Dry-run never initializes or enrolls Fleet. A one-use App setup
grant is redeemed only after argument and host-state checks, the read-only
setup plan (environment overrides, platform, source policy) and `--fleet-settings`
validation, and Fleet/`cloudflared` availability pass; dry-run and these rejections
leave the command usable until it expires. Checks that need the private envelope (resumed-workspace match,
optional-profile Fleet capability) follow redemption, so their failure requires a
fresh command. Ambiguous redemption is never retried automatically. Read the matching
ours-app `server/DEPLOYMENT.md` for exact task source-policy generation, external
Google/Cloudflare prerequisites and account-server setup. On uncertain enrollment
check account status before requesting a new payload; do not reset identities or
replay a consumed invitation.

Workspace setup requires the trusted invocation configuration `OURS_ACCOUNT_ORIGIN`
to name the exact HTTPS account origin. The generated App command also carries
`OURS_WORKSPACE_HOST`, the exact account-record hostname; it takes precedence over
`OURS_WORKSPACE_DOMAIN`. An operator bootstrap without an exact host may instead
configure `OURS_WORKSPACE_DOMAIN`, accepting one DNS label under that suffix. A
missing configuration has no historical-domain fallback. Never obtain these trust
values from a grant, redeemed envelope, or query. Grant origins are checked before
redemption; envelope origins and hosts are checked before setup/enrollment, and
the same trusted configuration is forwarded to Fleet. A v2 grant has no hostname.

This installer path sets up the root account deployment only. An account deployment
served under a path on the same origin (the isolated nightly App at
`https://app.ours.network/nightly`, selected by `OURS_ACCOUNT_BASE_PATH=/nightly`)
issues version 3 grants that Fleet redeems itself: install first, then run the App's
`ours-fleet setup-tunnel` command. With `OURS_ACCOUNT_BASE_PATH` set, `--setup-workspace`
refuses before any command or request, and a version 3 grant is never redeemed here.

To move an existing same workspace to another configured origin, obtain a fresh
payload from the moved account server, select that trusted origin explicitly, and add
`--workspace-migrate-app-origin`. Fleet verifies the signed binding receipt before
changing local origin trust, preserves identities/config/device records, and
restarts the runtime. An implicit origin change is rejected. Browser account
cookies/device IndexedDB must be linked anew on the new origin. See the app
server/DEPLOYMENT.md switching procedure.

Workspace setup automatically reuses the saved managed gateway profile (or explicit `--config`/`OURS_CONFIG`), including a host with a non-default server state directory. It does not reinstall server/client state, create identities, or initialize an existing Fleet configuration. It requires Fleet capability `workspace.enroll.preserve-profile-v1` and passes `--preserve-profile`; Fleet requires the matching Messenger capability before posting signed enrollment. Hosts running older Messenger must first update that host service through its supported installer lifecycle; this wrapper never guesses or replaces its server directory. After Owner releases Messenger/Fleet/installer, app bootstrap pins must be updated before removing the preview guard.

### File permissions are not validated

The installer creates its private files and directories owner-only (0600/0700),
but it does not refuse, skip or rebuild anything because of an existing file's or
directory's permission bits. Readable modes such as 0644/0664 files and
0755/0775 directories are accepted; type, ownership, link and content checks
remain, and real operating-system errors are reported as they occur.

### Private-context Docker script permissions

Fresh image builds explicitly make non-secret maintenance/runtime scripts readable by the container user even when the host build context was copied under umask077. Host scripts, selected source policy and state retain their private permissions.

For a pending installation using an older image, run the corrected installer against the same pending workspace. It recognizes older shipped script COPY instructions, updates those image COPY modes and rebuilds the daemon image from the retained source selection. It leaves host data and enrollment state intact and qualifies the rebuilt image before preparing services. A private retry marker retains the rebuild requirement after interruption; it is removed only after verification succeeds. This rebuild resolves third-party transitive dependencies using the existing testing-delivery rules; selected Ours versions and integrity remain release-checked. It is not a byte-identical image permission-layer repair.

Fresh server setup checks its loopback daemon, Cowork and Messenger ports before
writing the installation configuration. Occupied implicit defaults advance to a
free port, skipping reserved sibling ports; the selected values are saved in the
installation record and used by native/container services, gateway and client
profile generation. An explicitly requested occupied port fails with a diagnostic.
Existing installation records keep their ports and identities. A listener acquired
by another process after preflight still causes startup to fail safely; no foreign
process is stopped and no retained installation is silently moved.

The Fleet client includes `@ours.network/fleet-codex` and
`@ours.network/fleet-claude-code` in the same versioned package directory as
Fleet. The installer checks all three versions and archive digests before
publishing the Fleet command. This does not activate either plugin in a user
profile. The separate MCP integrations retain their own versions.

Workspace setup pins Fleet `3.3.0` with its recorded registry integrity. This release includes first-time Fleet setup through the host API for the account App, App access to the workspace services through a sealed channel to each linked device, v2 positional one-use grants and automatic QR/connection-code output from `ours-fleet setup-tunnel`, optional private file/stdin inputs for legacy v1 payloads, a separate `ours-fleet link-device` command for additional devices, host prerequisite checks before the one-time workspace proof (`setup-tunnel --check`), `setup-tunnel --resume` to finish a setup that stopped after the host saved its private pending setup record (not when the proof's answer was lost, or after the setup window expired with an unconfirmed non-default port), and persists the available Fleet loopback port used by the workspace tunnel. It also accepts a setup-generated configuration left behind after the host enrollment state was removed, runs the host Codex when it is at least as new as the packaged one, offers only the Codex models the signed-in account can use, and removes the temporary setup contact after confirmation. Fleet serves no pages and opens no browser: every screen is in the App. Fleet also serves the workspace notification routes, produces notifications through the server gateway with the imported producer credential, serves the notification presence socket inside that channel so an open App receives no push, and defaults agent wakes to `monitor.interrupt: after_tool` (Hermes: no interrupt; role snapshots saved before this default keep no interrupt). Existing installation identities and configured ports remain retained; a retained-port collision fails safely.

**Coming from Fleet 2.x.** A 2.x installation is not updated in place; see [Data from before permanent agent IDs](#data-from-before-permanent-agent-ids). The App and the computer must change together: the 2.x App cannot open a workspace on this Fleet, and this App cannot open one on Fleet 2.x. Link every browser and phone again with `ours-fleet link-device`; earlier device links are not converted.

### App tunnel setup prerelease sequencing

The simplified App flow shows one copyable `ours-fleet setup-tunnel <encoded-v2-grant>`
command for the installed host, including an SSH session on a VPS. Its argument
contains only the existing v2 single-use grant (`version`, `appOrigin`, `code`,
`expiresAt`), never a connector token or broad provider credential. The command can
appear in shell history and process listings: keep it private and remove it from
history after use. Base64 is encoding, not encryption. Server-side expiry and
one-time redemption remain enforced. Fleet checks prerequisites before HTTPS POST
redemption; it never prints the grant or puts it in a URL, and retains existing
signed-root binding and scoped connector token-file controls. It prints the QR and
connection code automatically; the App checks readiness and opens the code field.
Private `--file`/`--stdin` transports remain optional and are the only transports
for legacy v1 payloads with long-lived credentials.

The stable installer release manifest selects published Fleet `3.3.0`
and its actual registry integrity through the normal release manifest/source-policy
generators. This release includes v2 argument and private-input support.
Existing v1 private-file enrollment remains compatible. The legacy
App wrapper refuses an older Fleet before reading or redeeming its grant.

The MCP suite discovers all identities on the selected daemon, including
managed Fleet agents and terminal agents. Client notification bookkeeping does not
partition the default Principal. MCP-created identities have type `agent`, and
same-Principal peers message directly by name without contact invitations. After
updating, restart the native Claude/Codex sessions so their MCP processes load the
new package; use `ours-fleet service check` to confirm managed Fleet services use
the updated release. Existing identities and their bindings must not be recreated
to resolve a discovery-list problem.

The notification gateway permits daemon-authenticated producer selection only on
POST `/api/v1/send` and `/api/v1/delete-target`. The latter retires a removed
conversation using the credential's fixed user/source scope. Browser inbox
`/api/v1/delete` continues to require the user credential. The notification
service must support the scoped lifecycle route; this change does not repin or
publish an installer release.

## Boot and failure recovery

Docker long-running daemon, Telegram, Cowork, Messenger/Notifications and gateway
containers use `unless-stopped`. They resume when the selected Docker Engine
starts, and Docker restarts a failed container with its built-in backoff. A manual
`docker stop`, `ours-install server stop`, or uninstall stays stopped across
Engine restarts. Administrative/maintenance jobs have no automatic restart.
Docker health status alone does not restart a container.

The four application containers also supervise their locked entrypoints. After
90 seconds of startup grace, probes run every 5 seconds with a 15-second timeout.
Three consecutive local health failures or a child exit stop its entire process
group (TERM, then KILL within 20 seconds) before restarting. Cowork's detached
workers carry an explicit supervisor-PID marker; recovery also kills those
owned groups and waits for them to stop before launching a replacement. Each container start
allows three automatic child recovery attempts, separated by exponential backoff
(5 seconds doubling, at most 5 minutes). Ten minutes of continuous readiness
restores that budget; any failed or timed-out probe, including one during a
daemon outage, restarts the interval. Exhaustion stops the children and exits the
container with status 75, so `unless-stopped` restarts it with Docker's own
backoff and `docker inspect` reports the restart count and exit code. The
container is never left running without its service. Each failed probe is logged
with a fixed classification only (`timeout`, `exit:N`, `spawn`, or a daemon
`liveness:`/`readiness:` class such as `liveness:unreachable` or
`readiness:auth`), never probe output. The daemon probe separates anonymous
liveness (`/selection` answers) from authenticated readiness.
Consumers wait for authenticated readiness of their pinned daemon instance and
do not spend their recovery budget on a daemon outage. The gateway uses Docker
process recovery only; a gateway hang requires operator restart.

Re-run `server install` to deliver recovery to an existing installation without
changing its retained exact packages, identity, credentials, volumes or config.
This explicit install starts its selected services, as before. `server update`
with reviewed storage compatibility delivers the new selected release and
restores only previously running services. Retained runtime scripts are refreshed
and rebuilt on install; an interrupted refresh retains a rebuild marker. The
restart policy overlay also covers retained Compose files. Reconciliation updates
only this project's recorded long-running containers and does not start or
recreate a deliberately stopped container. `server start` can reconcile policies
but does not retrofit health supervision into an old image: run install/update.
Backup, restore and update still stop writers before maintenance, and a failed
maintenance operation keeps them stopped. `server uninstall` (also `ours-uninstall --state-dir PATH` for a managed
schema-2 installation) stops and removes managed services, retaining volumes,
identity and credentials. It refuses unfinished transitions and data purge.
Recovery introduces no host watchdog or service.

Host boot is a separate prerequisite. On Linux, enable the selected Docker
Engine system service; rootless Docker additionally needs its user service and
user linger. The installer reports read-only boot diagnostics and does not enable
or restart host services. It reads the persistent `docker.service` unit-file
state, not whether Docker is running now: when Docker is running but not enabled,
it says that ours components depending on Docker will not start automatically
after a reboot and prints the optional command (`sudo systemctl enable
docker.service`, or `systemctl --user enable docker.service` plus
`sudo loginctl enable-linger USER` for rootless Docker). A masked unit, or a host
not booted with systemd or with no `docker.service` (WSL with Docker Desktop integration, snap,
OpenRC and similar), gets the same warning without a systemctl command. A reachable remote Engine or Docker Desktop context
cannot prove boot recovery on this machine. A custom Unix socket also has an
unverified boot-service binding; a host unit cannot establish its startup. On macOS/Windows with WSL, enable Docker
Desktop startup at sign-in; this does not provide pre-login startup. Rootless
Podman Compose requires the enabled socket/restart-service and linger preflight; Quadlet instead qualifies its user generator and uses systemd-owned boot activation.
Native package mode retains its package-owned systemd user/launchd services:
Linux needs user linger for pre-login startup, macOS needs a GUI login session,
and native hung-process recovery is not supplied by this Docker supervisor.
Fleet stays on the host with Fleet-owned lifecycle and crash protection. Installing
the exact Fleet nightly binary does not upgrade or restart an existing supervisor.
The published no-policy core delivery is a verified recovery omission that
reproduces the reported symptom. The original incident cause remains unconfirmed:
actual host Engine availability, installed policies and pre-reboot stopped state
still require Owner confirmation.

### Image names and component versions

Published images are fetched and verified by digest. After runtime/maintenance
pair verification, the installer creates local versioned tags such as
`ours-runtime:2.3.1-server` and `ours-maintenance:2.3.1-server` (or `-daemon`
for the plugin-only variant). Compose and maintenance use these names directly,
so the Containers image column and Images list show the same release. The version
identifies the release set, not every bundled npm package.

After successful service readiness, an old `ours-<installation-id>:runtime` or
`:maintenance` alias is removed only if it resolves to the same image as the
surviving versioned name. Container names, Compose project, volumes, identities
and credentials are preserved. Local source builds and legacy installations
without a retained published descriptor keep their installation-scoped tags.

Versioned tags are shared between installations and are not deleted when one
installation or staging candidate is removed. Acquisition, repair and rollback
select the retained exact source policy and verified registry digests. A source
build records its local-image mode in the runtime directory so later operations
do not accidentally select a previously downloaded release with the same policy.

New published images expose direct Ours package versions as OCI labels, for
example `network.ours.package.cowork.version=2.0.4`, alongside
`org.opencontainers.image.version` for the overall release. Adding labels to
already-published image bytes requires a new release; local retagging preserves
the verified image bytes.

Compose names remain stable across upgrades: `ours-<installation-id>-cowork-1`.
The installation ID is derived from its root directory, not an image revision.

Fresh container installations use the Compose project `ours-workspace` (`ours-tools`
for the plugin-only product). If an unrelated container, volume or network occupies
that namespace, the installer selects `-2`, `-3`, and so on. Stopped containers and
unused volumes/networks also count. Ownership is bound to the installation root
and daemon instance UUID using resource labels; the name alone is not ownership.
Setup likewise ignores unrelated Compose projects that only share the `ours-`
prefix. Containers that do show signs of an Ours installation whose record is
missing or unreadable still stop setup until you pass `--state-dir`.
The selected project is retained in `installation.json`, so subsequent install,
start, update and repair commands use the same project. An index is not an implicit
request to create a second installation. Existing recorded projects are unchanged;
there is no automatic project-name migration.


Fresh workspace setup enables the optional Telegram bridge without asking. Choose
explicitly with `--optional-components telegram` or opt out with
`--optional-components none`. Existing installations keep their selected services
on update and repair, so an earlier opt-out is not overwritten.

Run `ours-install configure` to change optional components later, or use
`ours-install configure --enable telegram` / `ours-install configure --disable telegram`.
Add `--state-dir PATH` when needed and `--dry-run` to preview. Disabling removes the
service, retaining its data and credentials; enabling reuses them. Published
images remain shared, so this does not remove Telegram package bytes from the image.
If configuration is interrupted, repeat configure to finish before updating.
See [component analysis and validation](../../docs/validation/optional-components.md).
