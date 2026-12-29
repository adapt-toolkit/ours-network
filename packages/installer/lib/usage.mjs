// Public setup and maintenance commands.
export const USAGE = `ours-install — interactive setup with optional CLI presets.

  ours-install
    Asks what you would like to do: add collaboration tools to the agent apps
    you already use, install the complete Ours workspace, connect to a workspace
    on another computer, or another setup. When Ours is already installed it
    offers Update (recommended), Repair, Remove or Cancel instead, keeping the
    installation's product, runtime and connected apps. Your existing agent
    configuration, skills, plugins and settings are kept.
    Full setup runs the server in Docker or Podman, which provide the gateway local clients need.
    Native mode is offered for server-only setup. Windows uses WSL.

  Collaboration tools only (one Ours service in Docker, plugins for Claude Code and Codex):
    ours-install --plugin-only --state-dir ~/.ours-install --integrations claude-code,codex

  Run the newest installer release (@latest, or @nightly) without typing npx:
    ours-install update [--nightly]
    Uses npx --yes @ours.network/install@<tag>; without npx, npm i -g installs that
    tag and its ours-install starts. Either way the new installer opens its normal setup.

  Change optional components of an existing workspace (versions and data are retained):
    ours-install configure [--state-dir PATH]
    ours-install configure --enable telegram [--state-dir PATH]
    ours-install configure --disable telegram [--state-dir PATH]
    ours-install configure --optional-components none [--dry-run] [--state-dir PATH]
    Disabling removes its container/service, not its stored data or credentials.

  Explicitly change the backend of an existing container installation:
    ours-install configure --container-engine docker|podman [--container-orchestrator compose|quadlet] [--dry-run] [--state-dir PATH]
    Confirm interactively or use --confirm with the explicit destination. Podman defaults to Compose
    when changing from Docker; existing Podman orchestration is retained unless explicitly changed.
    Review with --dry-run first. Optional components and native-package conversion are not part of migration.

  Remove Ours completely (lists everything first; asks you to type "remove ours"):
    ours-install remove [--state-dir PATH] [--dry-run]

  Install now, configure Fleet agents in the App after linking:
    ours-install --scope all --name Alex --surname Taylor --principal-name alex@laptop \\
      --disable-fleet-agents-setup \\
      --optional-components telegram --return-to-app https://example.com/
    Remaining installation choices are prompted on a terminal. No enrollment credentials or expiry.
    When it finishes, the terminal directs you back to the App (the given address, display only).

  Full stack, with every required answer preset (no prompts):
    ours-install --mode docker --state-dir /private/ours --integrations codex,fleet --fleet-settings /private/fleet.json

  Server preset (native is an alias for packages):
    ours-install server --mode native --state-dir /private/ours
    ours-install server install --mode docker --state-dir /private/ours

  Client preset for an existing server:
    ours-install client --config /private/profile.json --integrations codex,fleet --fleet-settings /private/fleet.json

  Update a retained installation, preserving its identities:
    ours-install all update --mode docker --state-dir /private/ours --integrations codex,fleet --fleet-settings /private/fleet.json --compatible

  --plugin-only             collaboration tools only: the daemon service and the Claude Code/Codex
                            plugins; no workspace apps, Fleet, Telegram or gateway (Docker or Podman)
  --scope all|server|client   preset which parts to configure (default all)
  --action install|update    equivalent to the positional operation
  --mode docker|native      packages is also accepted for native mode
  --container-engine docker|podman  server container backend (default Docker); retained for maintenance
  --container-orchestrator compose|quadlet  Podman only (default Compose); retained for maintenance
  --state-dir PATH          installation root; required for all/server
  --name NAME               Messenger given name
  --surname SURNAME         Messenger family name
  --principal-name NAME     permanent name of a new installation, shown to contacts, e.g. alex@laptop;
                            without it, this computer's user and host name. An existing name is kept
  --disable-fleet-agents-setup  install Fleet CLI without its roles/model wizard
  --return-to-app URL       App-guided setup: App address to show when done (https, ends in /)
  --optional-components LIST  telegram or none; fresh installs enable telegram, updates retain selection
  --integrations LIST       codex,claude-code,fleet; use none to skip clients explicitly
  --fleet-settings PATH     JSON settings for Fleet; required unless Fleet agents setup is disabled
  --fleet-task-workflow A[,B]  let these Fleet agents run Fleet task commands outside their command sandbox
  --config PATH             complete connection profile for client-only setup
  --sources PATH            explicit full development source policy override
  --port N                  public gateway port for Docker (default 3050; e.g. 4050)
  --server-url URL          external gateway URL (Docker install; configure authenticated entry separately)
  --cowork-port N           cowork port (default 3052)
  --messenger-port N        messenger port (default 8420)
  --compatible              required for server updates
  --migrate                 explicit legacy credential migration in the daemon configuration
  --dry-run                 show the validated plan without changing anything
  --help, -h                show help
  --version, -V             print installer version

Partial CLI presets on a terminal ask for the remaining choices. Without a terminal,
or with OURS_ASSUME_YES, supply complete CLI presets; missing answers fail before installation. Both input modes run the same
installer with preparation, identity restoration, update and readiness progress.
Fleet is configured but left stopped for operator review.

Scoped maintenance:
  ours-install server status|start|stop|restart|rebuild|uninstall --state-dir PATH
  ours-install server gateway-enable --state-dir PATH [--server-url URL]
  ours-install server access-issue --state-dir PATH --output PATH
  ours-install server access-replace --state-dir PATH --confirm
  ours-install server backup|restore server|daemon|telegram|cowork|messenger LABEL --state-dir PATH
  ours-install server recover --state-dir PATH --confirm [--principal-cid CID] [--messenger-identity NAME]
  ours-install server reset daemon|telegram|cowork|messenger --state-dir PATH --confirm

Install the selected channel with npm install -g @ours.network/install@nightly
(or @latest for a qualified stable release). Component versions come from the
installer's embedded release manifest. Node.js 22+ is required.
`;

export const UNINSTALL_USAGE = `ours-uninstall — remove one ours daemon and what attaches to it.

  ours-uninstall [--state-dir PATH] [--purge] [--dry-run] [--help] [--version]

Removes the boot service, stops the daemon, and removes the global packages —
but ONLY when no other daemon on this machine still needs them. A component
still pointing at this daemon stops the run before anything is removed, so a
run that refuses leaves the daemon whole rather than half-dismantled.

  --state-dir  which daemon to remove (default ~/.ours). A daemon IS its state
               directory, so this is the only thing that names one.
  --purge      also delete the state directory itself. Never the default, never
               done non-interactively, and it asks you to type the full path —
               identity keys exist nowhere else and no peer can give them back.
  --dry-run    print what it WOULD remove and remove nothing
  --help       show this help and exit
  --version    print the version and exit

When OURS_CONFIG selects a prepared host profile, remove selected client
attachments only. The shared profile/credential and Compose daemon are kept,
including under --purge.`;
