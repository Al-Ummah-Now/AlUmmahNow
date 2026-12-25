#!/bin/bash
# Prepares the relay's server: Debian 13, Ubuntu 24.04 or 26.04. Runs on the server as root. Safe to run again.
#   New server:      create-server.sh gives it to Hetzner, which runs it on the first start.
#   Existing server: prepare-server.sh sends it over SSH, with --confirm-ssh.
# Docker, security updates by themselves, a firewall (443 and 22 only), SSH with keys only, restarts when nobody is live.
# Nothing in it is secret, or particular to one server.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
rm -f /opt/rtmp-relay/prepared
# shellcheck source=/dev/null
. /etc/os-release
case "$ID $VERSION_ID" in
  'debian 13') docker=(docker.io docker-cli docker-compose) ;;
  'ubuntu 24.04' | 'ubuntu 26.04') docker=(docker.io docker-compose-v2) ;;
  *) echo "Debian 13, Ubuntu 24.04 or Ubuntu 26.04 is needed, this is $PRETTY_NAME" >&2; exit 1 ;;
esac
taken=$(ss -Hltnp 'sport = :443' | grep -v docker-proxy || true)
if [ -n "$taken" ]; then
  echo 'another program already uses port 443 here; nothing was changed' >&2; exit 1
fi

mkdir -p /run/sshd
if [ "$(sshd -T | sed -n 's/^port //p')" != 22 ]; then
  echo 'SSH does not use port 22 (only) here, and the firewall would lock you out; nothing was changed' >&2; exit 1
fi

put() { # path [mode], content on stdin. True when the file changed. What was there before us is kept once.
  local new; new=$(mktemp)
  cat >"$new"
  if cmp -s "$new" "$1"; then rm "$new"; return 1; fi
  if [ -e "$1" ] && [ ! -e "$1.before-relay" ]; then cp -p "$1" "$1.before-relay"; fi
  install -D -m "${2:-0644}" "$new" "$1"
  rm "$new"
}

# The firewall comes first, so that Docker never runs without it
apt=(apt-get -q -y -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confold)
"${apt[@]}" update
"${apt[@]}" install nftables unattended-upgrades jq curl sudo

put /etc/rtmp-relay.nft <<'F' || true
# A table of its own: Docker's rules stay as they are.
table inet rtmp_relay
delete table inet rtmp_relay
table inet rtmp_relay {
  chain input {
    type filter hook input priority filter; policy drop;
    ct state established,related accept
    ct state invalid drop
    iifname "lo" accept
    meta l4proto { icmp, ipv6-icmp } accept
    udp dport { 68, 546 } accept comment "the server's own address (DHCP)"
    tcp dport { 22, 443 } accept
  }
  # Ports Docker publishes never reach the chain above (nor ufw). They come through here, before Docker's own rules.
  chain published {
    type filter hook forward priority filter - 10; policy accept;
    iifname != "docker0" iifname != "br-*" ct state new ct status dnat ct original proto-dst != 443 drop
  }
}
F
put /etc/systemd/system/rtmp-relay-firewall.service <<'F' || true
[Unit]
Description=Firewall: RTMPS and SSH only
DefaultDependencies=no
Before=network-pre.target docker.service
Wants=network-pre.target
After=local-fs.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/rtmp-relay.nft
[Install]
WantedBy=multi-user.target
F
nft -c -f /etc/rtmp-relay.nft
systemctl daemon-reload
systemctl enable -q rtmp-relay-firewall
systemctl restart rtmp-relay-firewall

[ -n "${SETUP_SKIP_UPGRADE:-}" ] || "${apt[@]}" upgrade
# live-restore: an update of Docker itself does not cut the streams on air
restart=
if put /etc/docker/daemon.json <<<'{ "live-restore": true, "log-driver": "local" }'; then restart=1; fi
"${apt[@]}" install --no-install-recommends "${docker[@]}" iptables ca-certificates apparmor
systemctl enable -q --now docker
[ -z "$restart" ] || systemctl restart docker
docker compose version

put /etc/apt/apt.conf.d/20auto-upgrades <<'F' || true
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
F
put /usr/local/sbin/restart-when-idle 0755 <<'F' || true
#!/bin/sh
# Restarts the server when an update needs it (or after 30 days) and nobody is live. After a week of waiting it
# restarts anyway: encoders reconnect by themselves within about a minute.
set -eu
waiting=/run/reboot-required
up=$(cut -d. -f1 /proc/uptime)
if [ ! -e "$waiting" ] && [ "$up" -lt 2592000 ]; then exit 0; fi
live=$(docker exec rtmp-relay /rtmp-relay status 2>/dev/null | jq -r .streams || true)
if [ "${live:-0}" != 0 ] && ! find "$waiting" -mtime +6 2>/dev/null | grep -q .; then exit 0; fi
logger -t restart-when-idle "restarting for updates, ${live:-0} live"
systemctl reboot
F
put /etc/systemd/system/restart-when-idle.service <<'F' || true
[Unit]
Description=Restart for updates when no stream is live
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/restart-when-idle
F
put /etc/systemd/system/restart-when-idle.timer <<'F' || true
[Unit]
Description=Hourly check for a needed restart
[Timer]
OnCalendar=*-*-* *:17:00
[Install]
WantedBy=timers.target
F
systemctl daemon-reload
systemctl enable -q --now restart-when-idle.timer

# Last: SSH takes keys only. Never without a key.
if ! grep -qE '^[^#]*(ssh-|ecdsa-)' /root/.ssh/authorized_keys 2>/dev/null; then
  echo 'root has no SSH key; password sign-in was left as it is' >&2; exit 1
fi
# sshd takes the first value it reads, and reads this folder in alphabetical order: before 50-cloud-init.conf
sshd=/etc/ssh/sshd_config.d/00-keys-only.conf
unconfirmed=/etc/ssh/keys-only-unconfirmed
wanted='# Made by services/rtmp-relay/deploy/setup.sh
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
X11Forwarding no
AllowTcpForwarding no'
# The way back, on disk before anything changes. While $unconfirmed exists, the timer, or the next start of the server,
# removes our file, and SSH is as it was. prepare-server.sh deletes $unconfirmed once the key has signed in again.
put /usr/local/sbin/ssh-keys-only-undo 0755 <<F || true
#!/bin/sh
[ -e $unconfirmed ] || exit 0
rm -f $sshd $unconfirmed
sync
logger -t ssh-keys-only-undo "nobody confirmed that a key works: SSH is as before (\$1)"
# At boot SSH starts after this
[ "\$1" = boot ] || systemctl reload ssh || systemctl restart ssh
F
put /etc/systemd/system/ssh-keys-only-undo.service <<F || true
[Unit]
Description=Take back SSH with keys only, unless it was confirmed
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/ssh-keys-only-undo timer
F
put /etc/systemd/system/ssh-keys-only-undo.timer <<F || true
[Unit]
Description=Time to confirm SSH with keys only
[Timer]
OnActiveSec=${SETUP_UNDO_SECONDS:-180}
# The default lets it be a minute late
AccuracySec=1s
F
put /etc/systemd/system/ssh-keys-only-undo-boot.service <<F || true
[Unit]
Description=Take back SSH with keys only after a restart, unless it was confirmed
ConditionPathExists=$unconfirmed
Before=ssh.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/ssh-keys-only-undo boot
[Install]
WantedBy=multi-user.target
F
systemctl daemon-reload
systemctl enable -q ssh-keys-only-undo-boot.service
if [ "$(cat "$sshd" 2>/dev/null)" != "$wanted" ]; then
  if [ "${1:-}" = --confirm-ssh ]; then
    touch "$unconfirmed"
    systemctl restart ssh-keys-only-undo.timer
  fi
  printf '%s\n' "$wanted" >"$sshd"
  sync
  # What counts is what sshd makes of all its files together. Read whole before it is searched: grep -q in a pipe can
  # end sshd early, which counts as a failure
  now=$(sshd -T) || now=
  if [[ $now != *'passwordauthentication no'* || $now != *'kbdinteractiveauthentication no'* ]]; then
    rm -f "$sshd" "$unconfirmed"
    systemctl stop ssh-keys-only-undo.timer
    echo "another file sets SSH's password sign-in before ours can; SSH is as before:" >&2
    grep -rsiE '^ *(Password|KbdInteractive)Authentication' /etc/ssh/sshd_config /etc/ssh/sshd_config.d >&2 || true
    exit 1
  fi
  systemctl try-reload-or-restart ssh
fi

install -d -m 0755 /opt/rtmp-relay
touch /opt/rtmp-relay/prepared
echo 'the server is ready for deploy.sh'
