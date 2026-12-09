#!/bin/bash
# Runs DEMO.md's five scenes on testnet through the launcher and time-stamps
# every line each process prints, for render.py. From the repository's root,
# after `npm ci --ignore-scripts --prefix client`:
#
#   concordium/demo/run-demo.sh <roles dir> <capture dir>
#
# <roles dir> is the launcher's (sponsor.json, agent.json, owner.json); the
# capture dir is emptied first. Each process gets env -i, a throwaway HOME
# and, from the launcher, at most its own role's key. The run pays 3 CCD from
# the guard (1 in scene 2, 2 in scene 3) and stops whatever listens on ports
# 8402 to 8405 when it ends, so keep those ports free for it.
set -u
ROLES=${1:?usage: run-demo.sh <roles dir> <capture dir>}
CAP=${2:?usage: run-demo.sh <roles dir> <capture dir>}
NODEBIN=$(dirname "$(command -v node)")
SBHOME=$(mktemp -d)
ENVI=(env -i PATH="$NODEBIN:/usr/bin:/bin" HOME="$SBHOME")
rm -rf "$CAP"; mkdir -p "$CAP"

stamp() { perl -MTime::HiRes=time -ne 'BEGIN{$|=1} printf "%.3f\t%s", time, $_'; }
now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }
stop_port() { local p; p=$(lsof -nP -tiTCP:"$1" -sTCP:LISTEN); [ -n "$p" ] && kill $p; sleep 1; }
# The launcher doesn't pass a stop signal on to its child, so stop by port.
trap 'for p in 8402 8403 8404 8405; do stop_port $p; done; rm -rf "$SBHOME"' EXIT

bg() { # name, launcher args...
  local name=$1; shift
  ( "${ENVI[@]}" node client/deploy/ccd-demo.ts "$ROLES" "$@" 2>&1 | stamp > "$CAP/bg-$name.log" ) &
}
wait_for() { # file, pattern
  for _ in $(seq 1 60); do grep -q "$2" "$1" 2>/dev/null && return 0; sleep 0.5; done
  echo "timed out waiting for '$2' in $1" >&2; return 1
}

N=0
begin() { # scene, command as shown
  N=$((N+1)); ID=$(printf %02d $N)
  echo "$1" > "$CAP/$ID.scene"; echo "$2" > "$CAP/$ID.cmd"; now > "$CAP/$ID.start"
}
run() { # scene, command as shown, launcher args...
  begin "$1" "$2"; shift 2
  "${ENVI[@]}" node client/deploy/ccd-demo.ts "$ROLES" "$@" 2>&1 | stamp > "$CAP/$ID.out"
  now > "$CAP/$ID.end"; cut -f2- "$CAP/$ID.out"
}
restart_seller() { # name, price (empty for the usual)
  stop_port 8403
  bg "$1" seller $2
  wait_for "$CAP/bg-$1.log" "selling" || exit 1
}

bg facilitator facilitator
bg seller-1 seller
bg look-8404 look-alike 8404 pass
bg look-8405 look-alike 8405 own
wait_for "$CAP/bg-facilitator.log" "listening" || exit 1
wait_for "$CAP/bg-seller-1.log" "selling" || exit 1
sleep 2
now > "$CAP/t0"

# Scene 1: two look-alikes
run 1 "demo buy http://127.0.0.1:8404/report" buy http://127.0.0.1:8404/report
run 1 "demo buy http://127.0.0.1:8405/report" buy http://127.0.0.1:8405/report

# Scene 2: the real seller at 1 CCD
run 2 "demo buy http://127.0.0.1:8403/report" buy http://127.0.0.1:8403/report

# Scene 3: 2 CCD, held, approved, claimed
restart_seller seller-2 2000000
run 3 "demo buy http://127.0.0.1:8403/report" buy http://127.0.0.1:8403/report
M=$(grep -o 'request [0-9]* waits for a human' "$CAP/$ID.out" | head -1 | cut -d' ' -f2)
[ -n "$M" ] || { echo "no held request" >&2; exit 1; }
begin 3 "demo approve $M"
expect -c "
  set timeout 120
  log_user 1
  spawn ${ENVI[*]} node client/deploy/ccd-demo.ts $ROLES approve $M
  expect -re {Type [0-9]+ to approve[^\n]*: }
  sleep 2
  send \"$M\r\"
  expect eof
" 2>&1 | grep -v '^spawn ' | tr -d '\r' | stamp > "$CAP/$ID.out"
now > "$CAP/$ID.end"; cut -f2- "$CAP/$ID.out"
APPROVAL=$(grep -o '(transaction [0-9a-f]\{64\})' "$CAP/$ID.out" | head -1 | tr -d '()' | cut -d' ' -f2)
[ -n "$APPROVAL" ] || { echo "no approval" >&2; exit 1; }
run 3 "demo buy http://127.0.0.1:8403/report $APPROVAL" buy http://127.0.0.1:8403/report "$APPROVAL"

# Scene 4: 10 CCD, over the cap; then an old payment (8 Dec's request 16)
restart_seller seller-3 10000000
run 4 "demo buy http://127.0.0.1:8403/report" buy http://127.0.0.1:8403/report
restart_seller seller-4 ""
OLD=e3d67ccd97e8720387a699b5167fb2fb82a6b8eb61b84567bdd5c0cb9ec692f4
run 4b "demo buy http://127.0.0.1:8403/report $OLD" buy http://127.0.0.1:8403/report "$OLD"

# Scene 5: the record
begin 5 "demo record --md > record.md && head -20 record.md"
"${ENVI[@]}" node client/deploy/ccd-demo.ts "$ROLES" record --md > "$SBHOME/record.md" || exit 1
head -20 "$SBHOME/record.md" | stamp > "$CAP/$ID.out"
now > "$CAP/$ID.end"; cut -f2- "$CAP/$ID.out"
now > "$CAP/tend"
