# Set up Ours with one client connection

Fleet, the `ours` CLI and MCP clients share `~/.ours-client/profile.json`.
Set the server address once. The address is the HTTP gateway: clients append
`/daemon`, `/cowork`, `/messenger` or `/tg-connector` as needed. They do not
connect to server Unix sockets, discover server state directories, or try port
3050 after a connection failure. Fleet's local supervisor/harness sockets still
control local processes; they do not carry server management requests.

## Release availability

The nightly manifest selects one published dependency graph: SDK
`7.0.0-nightly.3`, CLI `7.0.0-nightly.3`, daemon `7.0.0-nightly.3`,
Fleet `3.0.0-nightly.43`, MCP/Codex/Claude Code `3.0.0-nightly.7`,
Telegram `3.0.0-nightly.8`, Messenger `3.0.0-nightly.7`, Notifications
`2.0.0-nightly.5`, and Cowork `3.0.0-nightly.20261225.10b2033`. Exact archive checksums are retained in
`releases/nightly.json`; the host CLI uses the same SDK/CLI pair.

The coordinated installer release must include these pins before using the
commands below. Its release gate verifies the actual registry and vendored
package graphs, client acquisition/retry, and rejection of dependency drift.
These checks do not deploy or certify an existing server installation.

The daemon includes ADAPT SDK/native `0.12.1` and the shutdown socket-reset
correction from [SDK PR70](https://github.com/adapt-toolkit/ours-sdk/pull/70).
Client profile commands do not control server processes.

## Personal Assistant on a new nightly workspace

First-time setup through this Fleet CLI or a matching nightly App enables
personal chat before Assistant starts. The App must request personal chat
during setup. Older Apps leave the mode unchanged. The setting affects new
profiles only. Existing profiles, paused delivery and environment overrides
keep their previous behaviour. This release writes the selected chat mode
before publishing the first configuration. If setup was interrupted on an
older release, check the selected mode as described below. An update does
not infer a different choice for an existing profile.

## Personal Assistant on an existing nightly workspace

Use a matching nightly App and a full installation with the Fleet integration.
Wait for active work to finish and run `ours-install update --nightly` as the
installing user in a separate terminal outside Fleet. Select **Update Ours**
for the existing workspace and keep the recovery backup. Check that the release
and installation match before proceeding. A server update can interrupt client
connections. On Linux the installer refreshes existing Fleet service definitions
and restarts active services still running the replaced release. Restarting the
manager interrupts all its agents. Wait for them to resume.

Run `ours-fleet --version` and `ours-fleet service check`. Confirm the Fleet version
above and resolve any stale or unconfirmed service before continuing. Use the same
Fleet home as the services. Run `ours-fleet assistant-chat status` first.
If the mode is already `on`, skip the next three commands. Keep an existing
pause or legacy choice unless the owner chooses to switch. Without an
environment override, use these commands to enable personal chat.

```sh
ours-fleet assistant-chat on
ours-fleet restart Assistant
ours-fleet assistant-chat status
```

The optional restart affects Assistant alone and requests context resumption. Wait for
readiness and reload the App. Confirm a message and reply in the conversation.
The setting persists across updates. System push is disabled in `/nightly/`.

## Personal conversations with persistent agents

Update Ours App and reload open tabs on each device before switching modes.
An older tab can retain previously displayed work logs. New managed persistent
agents start with personal conversations. For an existing named agent, open
its profile, select **Enable personal chat** and confirm. Wait for its current
work to finish, then restart that agent by name. Assistant has its own controls
described above. A worker still on Fleet nightly.40 can create cards that appear
as already read during a rolling upgrade.

To suspend personal delivery, choose **Pause** in the agent profile. **Show
work log** exposes internal prompts and tool activity after confirmation.
Keep the updated Fleet server in place. Earlier servers do not enforce work
log restrictions for named personal conversations.

## Channels in Ours App

Refresh the App on each device. The owner can send from **You** only when
connected to the contact. Managed agent histories are read-only and omit
files. **Discuss** opens a private message to that agent. The owner chooses
whether to include the reference and must explicitly send the message.

A worker on older Fleet may not list contacts until its next planned restart.
Let its active work finish. Before rolling back to Fleet nightly.41, wait for
pending discussions to finish. Older workers do not process those references.
Do not downgrade to nightly.40 after enabling personal chats for named agents.

## Resuming a managed Codex conversation after a provider change

Fleet checks the saved provider before resuming a managed Codex conversation
through ACP or a direct app-server connection. If the providers differ, Fleet
stops before sending a model request. The saved conversation ID stays in place.

If you see “This chat uses a different provider”, choose one of these actions.

- To keep the model context, restore the original provider and run
  `ours-fleet restart Assistant`.
- To use the new provider, save any context you still need and run
  `ours-fleet force-restart Assistant`. **This clears the model context.**

**Always include the agent name.** Replace `Assistant` with the affected
agent's exact name. Omitting the name targets every agent.

These checks were tested on Linux with Codex 0.166.0 and 0.177.4.
For a Windows proxy with startup arguments, use the path to the Codex
`.exe` instead of `codex.cmd`. Windows and macOS were not tested.
Conversations opened manually in the regular Codex client follow Codex's
own resume rules and were outside this test.

## Changing the Assistant model

In the personal conversation, open **Session settings**. Compare **Running now**
with **After restart**. Choose an available model or effort. **Save** records
the next start without changing the current session or shared Brains. Save or
cancel the pending selection before restarting or choosing **Change harness**.
To apply the saved settings, finish any active work first and confirm
**Restart Assistant**. Switching harness starts a new model context.
Personal messages remain available. A restart can interrupt an active turn.
If the dialog was closed during restart, reopen it to check the same operation
before requesting another restart.

## Choosing team models

Update Fleet first, then open the matching nightly App. Agree on models and
effort with Assistant in the original conversation. If a choice is missing,
Assistant proposes an option from the active subscriptions. Changing the
provider or increasing the cost requires agreement. The current account,
quota and model availability are checked again at launch. A returning member
keeps the model recorded for that task even if its template has changed.

## Pausing delivery

To pause delivery, run `ours-fleet assistant-chat pause`. In-flight work may
finish. Personal history remains readable after activation. To resume, repeat
the commands above. Keep the local Fleet state, including the identity marker
and chat database. The server recovery backup covers server data separately.

**Privacy warning.** Only if you accept exposing internal session activity,
run `ours-fleet assistant-chat legacy --confirm-private-transcript`, restart
Assistant and reload the App. This changes the conversation view and preserves
the personal history.

## Fresh full-stack setup on localhost:4050

For an agent asked to “put the daemon on localhost port 4050”, use **4050 as the
public gateway port**. The daemon's internal container port stays 3050. Docker
publishes only the gateway. Run as the user who will run Fleet and the harnesses.
Use Node.js 22+ and a working Docker Compose installation.

```sh
npm install -g @ours.network/install@nightly
ours-install all install --mode docker \
  --state-dir "$HOME/ours-server" \
  --port 4050 --integrations codex,claude-code
```

The installer starts the server, retains or creates its Messenger identity, issues a
separate client credential, and imports the connection into `~/.ours-client`.
For Fleet, add `fleet` to `--integrations` and provide
`--fleet-settings /absolute/path/fleet-settings.json`; see the Fleet settings
example in [assets/fleet-settings.example.json](assets/fleet-settings.example.json).
The example selects Codex for all three jobs; review its model and subscription
against the installed Fleet catalog before use. The installer prepares Fleet but leaves it
stopped for review. Use `--dry-run` first to inspect a complete preset.

Do not set `OURS_PORT=4050` in a client shell, Fleet role, or user service. The
single profile contains `serverUrl: "http://127.0.0.1:4050"`, with daemon requests
at `http://127.0.0.1:4050/daemon` and Cowork management at
`http://127.0.0.1:4050/cowork/management/rpc`.

## Existing or remote server

An older Docker installation needs its gateway enabled on the **server host**:

```sh
ours-install server gateway-enable --state-dir "$HOME/ours-server"
```

This is a server migration that may restart its services; perform it in an
approved maintenance window. Do not change identities or reinstall a populated
server to change a client address. `--port` on an existing installation cannot
silently move the retained public port.

For a remote host, expose the gateway through an authenticated HTTPS entrypoint
and select that URL when installing the server, for example
`--server-url https://ours.example.net/base`. The reverse proxy must preserve the
base prefix, streaming responses and WebSocket upgrades. Do not expose the
individual service ports.

Obtain an issued credential using `ours-install server access-issue --state-dir
/absolute/server/root --output /private/credential` on the server. Transfer it
privately to the client user. Never print the credential or put it into command
arguments, source control, chat, or a service unit. Use a private directory
(mode 0700) and credential/profile files (mode 0600).

Prepare a client profile (the UUID must be the selected server's actual instance):

```json
{
  "serverUrl": "https://ours.example.net/base",
  "endpoint": "https://ours.example.net/base/daemon",
  "expectedInstanceId": "11111111-2222-3333-4444-555555555555",
  "credentialPath": "/absolute/private/credential"
}
```

`endpoint` is optional for the client resolver; when present it must exactly match
`serverUrl + "/daemon"` after trailing-slash normalization. Older endpoint-only
profiles must be migrated explicitly: supply the actual gateway URL, not a
guessed address derived from a direct daemon port.

```sh
ours-install client --config /absolute/private/profile.json \
  --integrations codex,claude-code
```

This imports the profile and issued credential into `~/.ours-client`. All new
clients use that default without an environment export. A conflicting existing
server instance is refused and retained; do not delete it to bypass that check.
To change only the gateway address of the same server, prepare a private profile
with the new `serverUrl` and matching `/daemon` endpoint, keep its actual
`expectedInstanceId`, and run the same `ours-install client --config ...` command.
The installer validates authenticated access before importing the new address;
it preserves imported Fleet settings. New processes use the new address. A
failed verification leaves the old selection intact. A different server UUID
requires a separately planned migration, not an address edit.

Changing the retained Docker public listening port in place is not currently
supported. `--port 4050` above is for a fresh server. For an existing server,
configure an administered reverse proxy to its gateway at the desired address,
then use the same-instance client address procedure. Do not edit installation
state or recreate containers with new identities to work around this limitation.
Native server installations currently need a separately administered gateway;
the integrated gateway setup above uses Docker (or supported Podman Compose).

## Fleet and systemd

For a new Fleet setup, save the linked JSON example as an absolute private file
and run as the same user after importing the client profile:

```sh
ours-fleet init --settings /absolute/path/fleet-settings.json
```

If the installer already imported Fleet settings, reuse them explicitly:

```sh
ours-fleet init --settings "$HOME/.ours-client/fleet-settings.json"
```

These commands work without a terminal. A bare `ours-fleet init` is interactive.
The installer also accepts `--fleet-settings /absolute/path/fleet-settings.json`
and passes it to this same noninteractive path. Generated systemd and launchd services persist only the common
profile path, not a service URL, port, or token. Lingering user services therefore
use the same selection as CLI and MCP after logout/reboot. Detached Fleet task
workers inherit the common profile and do not inherit legacy service selectors.

`OURS_CONFIG` is an explicit override for the **whole client profile**. Use it only
when all relevant clients intentionally share that same alternate file. It is
not a per-service address override. For the normal setup, leave it unset.

When migrating existing units, inspect `systemctl --user cat 'ours-fleet-agent@.service'`
and any per-role drop-ins. Remove stale `OURS_PORT`, `OURS_STATE_DIR`,
`OURS_API_TOKEN`, `OURS_DAEMON_ID` and Cowork-local overrides from their owning
configuration. Regenerate Fleet units with `ours-fleet init --settings /absolute/path/fleet-settings.json`
in the intended profile environment, then restart affected client roles only after approval.
Already-running clients retain their current connection until restarted; editing
a profile does not rebind running identities. Do not restart the server for a
client-only profile correction.

## Verify and diagnose

```sh
curl --fail http://127.0.0.1:4050/.well-known/ours
ours config show --json
ours identity list --json
ours-fleet doctor
ours-fleet room list
```

Discovery must advertise the gateway and expected instance. `ours config show`
shows only connection metadata and a credential path, never the token. For a
remote server use its exact prefix in the discovery URL. Test both daemon
identity access and Cowork room listing: one succeeding does not prove the other.
Check `command -v ours-mcp` and `ours-mcp version` as well as the MCP binary launched
by the harness; Fleet can bundle a different MCP version than the global binary.

Missing/unsafe profiles, mismatched instances, rejected credentials, HTTP errors
and timeouts fail on the selected gateway. Fix that selection or service; do not
add localhost/socket fallbacks. If a task reports `room_probe_unavailable`, check
Cowork through the gateway. `control_unavailable` means Fleet could not query its
local role supervisor after its room checks; inspect the role's supervisor and
control channel separately. An active room alone does not establish agent readiness.
