#!/bin/bash
set -eu

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
account="${1:-${SUDO_USER:-}}"
if [[ $EUID != 0 || ! $account =~ ^[a-z_][a-z0-9_-]*$ ]] ||
   ! id -u "$account" >/dev/null || [[ $(id -u "$account") == 0 ]]; then
    echo "Run with sudo and specify the non-root Multicam service account." >&2
    exit 1
fi

destination=/usr/local/libexec/multicam
rule=/etc/sudoers.d/multicam-camera-overlay
install -d -o root -g root -m 0755 "$destination"
install -o root -g root -m 0644 \
    ../../multicam/platforms/raspberry_pi/{boot_config,camera_sensors}.py "$destination/"
install -o root -g root -m 0755 multicam-camera-overlay "$destination/"

candidate=$(mktemp /etc/sudoers.d/.multicam-camera-overlay.XXXXXX)
trap 'rm -f -- "$candidate"' EXIT
printf '%s ALL=(root) NOPASSWD: %s ""\n' "$account" "$destination/multicam-camera-overlay" > "$candidate"
chmod 0440 "$candidate"
visudo -cf "$candidate"
mv -f -- "$candidate" "$rule"
echo "Installed the camera overlay writer for $account. Restart Multicam."
