#!/bin/bash
# Sets up service control for the enrgdaq-control panel on the server.
#
#   sudo deploy/install-service-control.sh              install + verify
#   sudo deploy/install-service-control.sh --verify     only run the checks
#   sudo deploy/install-service-control.sh --uninstall  remove everything
#
# Options: --panel-user <user> (default: daq)
#          --panel-unit <unit> (default: enrgdaq-control.service)
#
# Installs:
#   /usr/local/sbin/enrgdaq-svc     root-owned helper with the unit allowlist
#   /etc/sudoers.d/enrgdaq-svc      lets the panel user run only that helper
#   <panel home>/.config/systemd/user/<panel unit>.d/service-control.conf
#                                   sets ENRGDAQ_SERVICE_HELPER for the panel
set -euo pipefail

PANEL_USER=daq
PANEL_UNIT=enrgdaq-control.service
MODE=install
HELPER=/usr/local/sbin/enrgdaq-svc
SUDOERS=/etc/sudoers.d/enrgdaq-svc
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --panel-user) PANEL_USER="$2"; shift 2 ;;
    --panel-unit) PANEL_UNIT="$2"; shift 2 ;;
    --verify) MODE=verify; shift ;;
    --uninstall) MODE=uninstall; shift ;;
    -h | --help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ $EUID -eq 0 ]] || { echo "Run as root: sudo $0 $*" >&2; exit 1; }
[[ "$PANEL_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "Invalid user name" >&2; exit 2; }
getent passwd "$PANEL_USER" >/dev/null || { echo "No such user: $PANEL_USER" >&2; exit 1; }

PANEL_HOME="$(getent passwd "$PANEL_USER" | cut -d: -f6)"
DROPIN_DIR="$PANEL_HOME/.config/systemd/user/$PANEL_UNIT.d"
DROPIN="$DROPIN_DIR/service-control.conf"

as_panel() { runuser -u "$PANEL_USER" -- "$@"; }
user_systemctl() { systemctl --user -M "$PANEL_USER@.host" "$@"; }

verify() {
  local failed=0 key scope owner unit state out
  echo "== Checking as $PANEL_USER =="
  if ! as_panel sudo -n "$HELPER" list >/dev/null; then
    echo "FAIL  $PANEL_USER cannot run $HELPER through sudo -n" >&2
    return 1
  fi
  while IFS=$'\t' read -r key scope owner unit; do
    out="$(as_panel sudo -n "$HELPER" status "$key" 2>&1 || true)"
    if grep -qx 'LoadState=not-found' <<<"$out"; then
      state=not-found
    else
      state="$(sed -n 's/^ActiveState=//p' <<<"$out")"
    fi
    case "$state" in
      active) echo "OK    $unit ($owner): active" ;;
      "" | not-found) echo "FAIL  $unit ($owner): cannot read status (${state:-error})"; failed=1 ;;
      *) echo "OK    $unit ($owner): $state" ;;
    esac
  done < <(as_panel sudo -n "$HELPER" list)
  if as_panel test -f "$DROPIN" && grep -q "ENRGDAQ_SERVICE_HELPER=$HELPER" "$DROPIN"; then
    echo "OK    $PANEL_UNIT has ENRGDAQ_SERVICE_HELPER set ($DROPIN)"
  else
    echo "FAIL  $PANEL_UNIT has no ENRGDAQ_SERVICE_HELPER drop-in"; failed=1
  fi
  return $failed
}

case "$MODE" in
  uninstall)
    rm -f "$HELPER" "$SUDOERS"
    as_panel rm -f "$DROPIN"
    user_systemctl daemon-reload || true
    echo "Removed. Restart the panel to apply:"
    echo "  sudo systemctl --user -M $PANEL_USER@.host restart $PANEL_UNIT"
    exit 0
    ;;
  verify)
    verify
    exit $?
    ;;
esac

echo "== Installing helper =="
bash -n "$SRC_DIR/enrgdaq-svc"
install -o root -g root -m 755 "$SRC_DIR/enrgdaq-svc" "$HELPER"
echo "$HELPER"

echo "== Installing sudoers rule =="
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
sed "s/^daq /$PANEL_USER /" "$SRC_DIR/enrgdaq-svc.sudoers" >"$tmp"
visudo -cf "$tmp" >/dev/null
install -o root -g root -m 440 "$tmp" "$SUDOERS"
echo "$SUDOERS"

echo "== Configuring $PANEL_UNIT =="
as_panel mkdir -p "$DROPIN_DIR"
printf '[Service]\nEnvironment=ENRGDAQ_SERVICE_HELPER=%s\n' "$HELPER" |
  as_panel tee "$DROPIN" >/dev/null
user_systemctl daemon-reload
echo "$DROPIN"

echo
if verify; then
  echo
  echo "Done. Restart the panel to pick up the setting:"
else
  echo
  echo "Installed, but some checks failed (see above). After fixing, restart the panel:"
fi
echo "  sudo systemctl --user -M $PANEL_USER@.host restart $PANEL_UNIT"
