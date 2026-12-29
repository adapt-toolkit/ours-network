#!/usr/bin/env bash
#
# FAIL-CLOSED publish guard. Runs immediately before EVERY npm publish and refuses (exit 1)
# unless the channel's invariants all hold. The cardinal rule it enforces: a nightly build can
# only ever reach the `nightly` tag, and a stable build can only ever reach @latest from main —
# the two paths are mutually unreachable, so nothing on the prerelease branch can move @latest.
#
# Usage: publish-guard.sh <channel> <package.json> <intended-npm-tag>
#   channel  = nightly | stable
#   package.json = path to the package about to be published
#   intended-npm-tag = the exact --tag value the caller will pass to `npm publish`
#
# nightly channel asserts:
#   - version matches *-nightly.*      (a semver pre-release; sorts below the clean X.Y.Z)
#   - intended tag == "nightly"        (never the default `latest` tag)
# stable channel asserts:
#   - GITHUB_REF == refs/heads/main    (stable publishes ONLY from main)
#   - version has NO prerelease suffix (a clean X.Y.Z)
#   - intended tag is "latest" or empty (the npm default)
#
# CANDIDATE HOLD. The live App tells people to install @nightly, and it cannot yet work with the
# Fleet that this Installer selects. Until the App is switched, prerelease publishes nothing except
# one reviewed Installer, under the `candidate` tag. There is no fallback to `nightly`.
#   publish-guard.sh candidate-source
#     prints release=true only for the merge of the reviewed commit, release=false for any other push
#   publish-guard.sh candidate <package.json> candidate
#     asserts that source, this exact name and version, and that no npm tag has moved
set -euo pipefail

candidate_commit=2bdbc8127e2970d285c76f764b2ea7ee4adeb4aa
candidate_name=@ours.network/install
candidate_version=3.0.0-nightly.51
candidate_nightly=3.0.0-nightly.50
candidate_latest=2.5.8

# 0: this push is the merge of the reviewed commit and holds exactly its files. 1: another push.
# Exits when it is that merge but anything about it is unexpected.
candidate_source() {
  local refuse="GUARD FAIL [candidate source]:" parents before
  local ci=(.github/workflows/installer.yml .github/workflows/scripts/publish-guard.sh)
  [[ "${GITHUB_EVENT_NAME:-}" == push && "${GITHUB_REF:-}" == refs/heads/prerelease ]] || { echo "$refuse only a push to prerelease" >&2; exit 1; }
  [[ "$(git rev-parse HEAD)" == "${GITHUB_SHA:-}" ]] || { echo "$refuse HEAD is not the pushed commit" >&2; exit 1; }
  read -ra parents <<< "$(git show -s --format=%P HEAD)"
  [[ "${parents[1]:-}" == "$candidate_commit" ]] || return 1
  [[ ${#parents[@]} == 2 ]] || { echo "$refuse not a merge of two commits" >&2; exit 1; }
  before="$(jq -r .before "$GITHUB_EVENT_PATH")"
  [[ "${parents[0]}" == "$before" ]] || { echo "$refuse the push contains more than this merge" >&2; exit 1; }
  # The reviewed files, plus the release workflow already on prerelease. Nothing else.
  git diff --exit-code --stat "$candidate_commit" HEAD -- . "${ci[@]/#/:(exclude)}" >&2 || { echo "$refuse files differ from the reviewed commit" >&2; exit 1; }
  git diff --exit-code --stat "$before" HEAD -- "${ci[@]}" >&2 || { echo "$refuse the merge changes the release workflow" >&2; exit 1; }
}

if [[ "${1:-}" == candidate-source ]]; then
  if candidate_source; then echo release=true; else echo release=false; fi
  exit 0
fi

channel="${1:?usage: publish-guard.sh <channel> <package.json> <intended-npm-tag>}"
pkg="${2:?missing package.json path}"
tag="${3:-}"

[[ -f "$pkg" ]] || { echo "GUARD FAIL: no such package.json: $pkg" >&2; exit 1; }
ver="$(jq -r .version "$pkg")"
name="$(jq -r .name "$pkg")"

fail() { echo "GUARD FAIL [$channel] $name@$ver (tag='${tag:-<default>}'): $1" >&2; exit 1; }

case "$channel" in
  nightly)
    [[ "${GITHUB_REF:-}" == "refs/heads/prerelease" ]] || fail "nightly publishes only from prerelease"
    [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]+$ ]] || fail "version is not a -nightly.N pre-release"
    [[ "$tag" == "nightly"   ]] || fail "nightly must publish with --tag nightly, never the default @latest"
    ;;
  candidate)
    candidate_source || fail "this push is not the merge of the reviewed commit"
    [[ "$name" == "$candidate_name" && "$ver" == "$candidate_version" ]] || fail "only $candidate_name@$candidate_version is approved"
    [[ "$tag" == "candidate" ]] || fail "must publish with --tag candidate, never nightly or latest"
    npm_state="$(curl -fsS --max-time 30 -H 'Cache-Control: no-cache' "https://registry.npmjs.org/${candidate_name/\//%2f}" \
      | jq -r --arg v "$ver" '[."dist-tags".latest, ."dist-tags".nightly, (."dist-tags".candidate // "free"), (if .versions | has($v) then "published" else "absent" end)] | join(" ")')"
    [[ "$npm_state" == "$candidate_latest $candidate_nightly free absent" ]] || fail "unexpected npm state (latest nightly candidate $ver): $npm_state"
    ;;
  stable)
    [[ "${GITHUB_REF:-}" == "refs/heads/main" ]] || fail "stable publishes only from main (GITHUB_REF='${GITHUB_REF:-<unset>}')"
    [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "stable version must be clean X.Y.Z with no pre-release suffix"
    [[ -z "$tag" || "$tag" == "latest" ]] || fail "stable must publish to @latest (default), not tag '$tag'"
    ;;
  *)
    echo "GUARD FAIL: unknown channel '$channel' (want nightly|stable|candidate)" >&2; exit 1 ;;
esac

echo "guard ok: [$channel] $name@$ver -> tag ${tag:-latest}"
