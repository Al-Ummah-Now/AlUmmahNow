#!/usr/bin/env bash
# Creates the relay's server at Hetzner Cloud: firewall, SSH key, server. Prints its address. Safe to run again: what
# exists by name is kept.
#
#   HCLOUD_TOKEN=… ./create-server.sh <server type> <location> <ssh public key file> <ssh from, e.g. 203.0.113.7/32>
#   HCLOUD_TOKEN=… ./create-server.sh check          which small types can be ordered now, and their prices
#
# The token is read from the environment, sent only to Hetzner, and never shown. Delete it in the Hetzner console after.
set -euo pipefail
NAME=rtmp-relay
: "${HCLOUD_TOKEN:?set HCLOUD_TOKEN}"
cd "$(dirname "$0")"

api() { # method path [json]
  # The token goes in on stdin, not as an argument other programs could see
  printf 'header = "Authorization: Bearer %s"\n' "$HCLOUD_TOKEN" |
    curl --silent --show-error --fail-with-body --config - -X "$1" -H 'Content-Type: application/json' ${3:+--data "$3"} "https://api.hetzner.cloud/v1$2"
}
id_of() { api GET "/$1?name=$NAME" | jq -r --arg k "$1" '.[$k][0].id // empty'; }

if [ "${1:-}" = check ]; then
  api GET '/server_types?per_page=50' | jq -r '
    .server_types[] | select(.memory <= 4 and .architecture == "x86") | . as $t | .locations[]? | select(.deprecation == null)
    | .name as $l | ($t.prices[] | select(.location == $l)) as $p
    | [$t.name, $l, "\($t.cores) vCPU", "\($t.memory) GB", "\($p.price_monthly.net) net/month", "\($p.included_traffic / 1e12) TB", (if .available == false then "NOT available" else "available" end)] | @tsv'
  api GET '/pricing' | jq -r '.pricing | "currency \(.currency), VAT \(.vat_rate)%", (.primary_ips[] | select(.type == "ipv4") | .prices[] | "IPv4 \(.location) \(.price_monthly.net) net/month")'
  exit
fi

[ $# = 4 ] || { sed -n '2,9p' "$0"; exit 2; }
type=$1 location=$2 keyfile=$3 sshfrom=$4
grep -Eq '^(ssh-ed25519|ecdsa-|ssh-rsa) ' "$keyfile" || { echo "$keyfile is not a public key" >&2; exit 2; }

key=$(id_of ssh_keys)
[ -n "$key" ] || key=$(api POST /ssh_keys "$(jq -n --arg n $NAME --rawfile k "$keyfile" '{name:$n, public_key:($k|rtrimstr("\n"))}')" | jq -r .ssh_key.id)

firewall=$(id_of firewalls)
[ -n "$firewall" ] || firewall=$(api POST /firewalls "$(jq -n --arg n $NAME --arg s "$sshfrom" '
  ["0.0.0.0/0", "::/0"] as $all | {name:$n, rules:[
    {direction:"in", protocol:"tcp", port:"443", source_ips:$all, description:"RTMPS, certificate, health"},
    {direction:"in", protocol:"tcp", port:"22", source_ips:[$s], description:"SSH, keys only"},
    {direction:"in", protocol:"icmp", source_ips:$all, description:"ping"}]}')" | jq -r .firewall.id)

if [ -z "$(id_of servers)" ]; then
  # IPv4 only: every encoder has it, and Docker hides the sender's address on IPv6, which the per-address limits need
  api POST /servers "$(jq -n --arg n $NAME --arg t "$type" --arg l "$location" --argjson k "$key" --argjson f "$firewall" --rawfile u cloud-init.yml '
    {name:$n, server_type:$t, location:$l, image:"debian-13", ssh_keys:[$k], firewalls:[{firewall:$f}], user_data:$u, public_net:{enable_ipv4:true, enable_ipv6:false}}')" >/dev/null
fi
server=$(id_of servers)
api POST "/servers/$server/actions/change_protection" '{"delete":true,"rebuild":true}' >/dev/null
api GET "/servers/$server" | jq -r '.server | "server \(.name) \(.server_type.name) \(.public_net.ipv4.ip) \(.status)"'
