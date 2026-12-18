#!/bin/sh
# Install the pinned obsidian-headless (`ob`) into the data volume.
#
# notes-mcp's image carries no obsidian-headless code (the package has no
# licence, so it is not redistributed): this script runs in an init
# container at pod start and installs it from npm instead.
#
# Environment:
#   OB_VERSION  exact obsidian-headless version to install, e.g. 0.0.14
#   OB_PREFIX   install prefix; `ob` ends up at
#               ${OB_PREFIX}/node_modules/.bin/ob (e.g. /data/ob)
#
# OB_PREFIX is a symlink to a release directory in ${OB_PREFIX}.releases/.
# A new release is installed and verified in its own directory, then the
# symlink is replaced with a single rename(2), so a failed or interrupted
# install never leaves a broken `ob` behind. When the requested version is
# already installed and runs, the script changes nothing.
set -eu

: "${OB_VERSION:?OB_VERSION must be set}"
: "${OB_PREFIX:?OB_PREFIX must be set}"

package=obsidian-headless
releases="${OB_PREFIX}.releases"

# npm needs a writable HOME and cache; the root filesystem is read-only.
scratch=$(mktemp -d /tmp/install-ob.XXXXXX)
export HOME="${scratch}/home"
export npm_config_cache="${scratch}/npm-cache"
export npm_config_update_notifier=false
mkdir -p "${HOME}"

staging=""
link=""
cleanup() {
  [ -n "${link}" ] && rm -f "${link}"
  [ -n "${staging}" ] && rm -rf "${staging}"
  rm -rf "${scratch}"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Print the version recorded in a package.json, or nothing when absent.
installed_version() {
  if [ -f "$1/node_modules/${package}/package.json" ]; then
    node -p 'require(process.argv[1]).version' \
      "$1/node_modules/${package}/package.json"
  fi
}

# Succeed when `ob` in the given prefix starts and reports its version.
ob_runs() {
  "$1/node_modules/.bin/ob" --version >/dev/null 2>&1
}

if [ "$(installed_version "${OB_PREFIX}")" = "${OB_VERSION}" ] &&
  ob_runs "${OB_PREFIX}"; then
  echo "${package}@${OB_VERSION} is already installed in ${OB_PREFIX}"
  exit 0
fi

echo "Installing ${package}@${OB_VERSION} into ${OB_PREFIX}"
mkdir -p "${releases}"
staging=$(mktemp -d "${releases}/${OB_VERSION}.XXXXXX")
npm install --prefix "${staging}" --no-audit --no-fund --omit=dev \
  --no-package-lock --loglevel=warn "${package}@${OB_VERSION}"

if [ "$(installed_version "${staging}")" != "${OB_VERSION}" ]; then
  echo "npm installed the wrong ${package} version in ${staging}" >&2
  exit 1
fi
echo "Installed ob version: $("${staging}/node_modules/.bin/ob" --version)"

# An OB_PREFIX that is a real directory (not managed by this script) has to
# move aside before the symlink can replace it.
if [ -d "${OB_PREFIX}" ] && [ ! -L "${OB_PREFIX}" ]; then
  mv "${OB_PREFIX}" "${releases}/unmanaged.$$"
fi

# Swap the symlink atomically: create it beside OB_PREFIX, then rename it
# over OB_PREFIX.
release=$(basename "${staging}")
link="${OB_PREFIX}.link.$$"
ln -s "$(basename "${releases}")/${release}" "${link}"
node -e 'require("fs").renameSync(process.argv[1], process.argv[2])' \
  "${link}" "${OB_PREFIX}"
link=""
staging=""

# Remove every release except the live one.
for old in "${releases}"/*; do
  [ "$(basename "${old}")" = "${release}" ] || rm -rf "${old}"
done

ob_runs "${OB_PREFIX}"
echo "${package}@${OB_VERSION} is installed in ${OB_PREFIX}"
