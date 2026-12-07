#!/usr/bin/env bash
# Dedicated GitHub-hosted runtime qualification only. Never provision a user host.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && -n ${RUNNER_TEMP:-} && -n ${GITHUB_PATH:-} && -n ${GITHUB_ENV:-} ]] ||
  { echo 'This provisioning script is for the isolated GitHub Actions runner' >&2; exit 2; }
[[ $(uname -m) == x86_64 && $(id -u) -ne 0 ]] || { echo 'Native non-root Linux amd64 required' >&2; exit 2; }
prefix="$RUNNER_TEMP/ours-podman-6"
src="$RUNNER_TEMP/podman-source"
[[ ! -e $prefix && ! -e $src ]] || { echo 'Unexpected existing qualification runtime' >&2; exit 2; }
mkdir -p "$prefix/bin" "$prefix/libexec"
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends git make gcc pkg-config \
  libseccomp-dev libsystemd-dev libgpgme-dev libbtrfs-dev libapparmor-dev libsubid-dev libsqlite3-dev \
  uidmap conmon crun catatonit passt fuse-overlayfs
git clone --depth 1 --branch v6.2.1 https://github.com/podman-container-tools/podman.git "$src"
[[ $(git -C "$src" rev-parse HEAD) == 3471162efb28760529d852706c493c29245def6d ]]
GOFLAGS=-p=2 GOTOOLCHAIN=local make -C "$src" -j1 podman rootlessport PREFIX="$prefix"
install -m 755 "$src/bin/podman" "$prefix/bin/podman"
install -m 755 "$src/bin/rootlessport" "$prefix/libexec/rootlessport"
fetch() {
  local url=$1 output=$2 hash=$3
  curl -fLsS --retry 2 -o "$output" "$url"
  printf '%s  %s\n' "$hash" "$output" | sha256sum -c -
}
fetch https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-x86_64 "$prefix/bin/docker-compose" cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359
fetch https://github.com/containers/netavark/releases/download/v2.1.0/netavark.gz "$prefix/netavark.gz" 39fb540daf7578a793510b27b592b10f17b5d9aa3b07bc5c3f40881f12d590bd
fetch https://github.com/containers/aardvark-dns/releases/download/v2.1.0/aardvark-dns.gz "$prefix/aardvark-dns.gz" a7bc5252ee0e083f3f46d5bb9dc5f0abdbaa31a70a5a19012412dc8055ac2976
gzip -dc "$prefix/netavark.gz" > "$prefix/libexec/netavark"
gzip -dc "$prefix/aardvark-dns.gz" > "$prefix/libexec/aardvark-dns"
chmod 755 "$prefix/bin/docker-compose" "$prefix/libexec/netavark" "$prefix/libexec/aardvark-dns"
# Ubuntu restricts unprivileged user namespaces to named application profiles.
# Register only this pinned CI binary, as the distro does for /usr/bin/podman;
# keep the kernel restriction and all other application/container policy intact.
if [[ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns && $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns) == 1 ]]; then
  profile=/etc/apparmor.d/ours-ci-podman
  [[ ! -e $profile ]] || { echo 'Unexpected retained CI Podman AppArmor profile' >&2; exit 1; }
  cat > "$prefix/podman.apparmor" <<PROFILE
abi <abi/4.0>,
include <tunables/global>
profile ours-ci-podman "$prefix/bin/podman" flags=(unconfined) {
  userns,
}
PROFILE
  sudo install -m 644 "$prefix/podman.apparmor" "$profile"
  sudo apparmor_parser -r "$profile"
  echo 'Registered the pinned CI Podman path for restricted user namespaces'
  # Ubuntu 26.04's pasta profile omits termination from Podman (runner-images#15182).
  # Grant only SIGTERM receipt from this named CI executable profile.
  if [[ -f /etc/apparmor.d/usr.bin.pasta ]]; then
    sudo sed -i '$ i\  signal (receive) set=(term) peer=ours-ci-podman,' /etc/apparmor.d/usr.bin.pasta
    sudo apparmor_parser -r /etc/apparmor.d/usr.bin.pasta
    echo 'Allowed pasta SIGTERM receipt from the pinned CI Podman profile'
  fi
fi
export PATH="$prefix/bin:$PATH"
export PODMAN_COMPOSE_PROVIDER="$prefix/bin/docker-compose"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
# A fresh hosted runner has no retained Ours or Podman selection.
mkdir -p "$HOME/.config/containers" "$HOME/.config/systemd/user"
for path in "$HOME/.config/containers/storage.conf" "$HOME/.config/containers/containers.conf" "$HOME/.config/containers/containers.conf.d" "$HOME/.config/systemd/user/podman.socket" "$HOME/.config/systemd/user/podman.service" "$HOME/.config/systemd/user/podman-restart.service"; do
  [[ ! -e $path ]] || { echo "Unexpected retained Podman configuration: $path" >&2; exit 1; }
done
# Podman 6 honors the distro graphroot even for a rootless invocation.
# Give this disposable runner's native client and user service the same private store.
cat > "$HOME/.config/containers/storage.conf" <<STORAGE
[storage]
driver="overlay"
graphroot="$HOME/.local/share/containers/storage"
runroot="$XDG_RUNTIME_DIR/containers"
[storage.options.overlay]
mount_program="$(command -v fuse-overlayfs)"
STORAGE
# Podman 6 loads system drop-ins after the main user file. Use a late user
# drop-in so inherited runner settings cannot replace this runtime selection.
mkdir -p "$HOME/.config/containers/containers.conf.d"
cat > "$HOME/.config/containers/containers.conf.d/zz-ours-ci.conf" <<CONFIG
[engine]
helper_binaries_dir=["$prefix/libexec","/usr/libexec/podman","/usr/libexec","/usr/lib"]
init_path="$(command -v catatonit)"
[network]
network_backend="netavark"
# Netavark 2 no longer accepts an inherited distro iptables selection.
firewall_driver="nftables"
CONFIG
install -m 644 "$src/contrib/systemd/user/podman.socket" "$HOME/.config/systemd/user/podman.socket"
for unit in podman.service podman-restart.service; do
  sed "s|@@PODMAN@@|$prefix/bin/podman|g" "$src/contrib/systemd/user/$unit.in" > "$HOME/.config/systemd/user/$unit"
done
sudo loginctl enable-linger "$(id -un)"
sudo systemctl start "user@$(id -u).service"
systemctl --user daemon-reload
systemctl --user enable --now podman.socket
systemctl --user enable podman-restart.service
# The debug config loader reports loaded filenames; retain diagnostics without
# printing the runner's inherited environment or credentials.
podman --remote=false --log-level=debug info --format '{{.Host.Security.Rootless}}'
podman --remote=false version
podman --remote --url "unix://$XDG_RUNTIME_DIR/podman/podman.sock" version
"$PODMAN_COMPOSE_PROVIDER" version --short
printf '%s\n' "$prefix/bin" >> "$GITHUB_PATH"
printf 'PODMAN_COMPOSE_PROVIDER=%s\nXDG_RUNTIME_DIR=%s\nDBUS_SESSION_BUS_ADDRESS=%s\n' "$PODMAN_COMPOSE_PROVIDER" "$XDG_RUNTIME_DIR" "$DBUS_SESSION_BUS_ADDRESS" >> "$GITHUB_ENV"
