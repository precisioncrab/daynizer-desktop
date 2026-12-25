#!/bin/sh
# Add a Radicale user, or change their password, in config/users (bcrypt).
#
#   ./add-user.sh alice
#
# The password is typed, never shown, and never passes through the shell or a
# file other than config/users. Runs Python inside the Radicale image, so no
# local Python is needed. Radicale reads the file on the next login; no restart.
set -eu
cd "$(dirname "$0")"

if [ $# -ne 1 ]; then
  echo "Usage: ./add-user.sh <username>"
  exit 2
fi

image=$(sed -n 's/^[[:space:]]*image:[[:space:]]*//p' docker-compose.yml | head -n 1)
mkdir -p config

docker run --rm -it -v "$PWD/config:/cfg" -e NEW_USER="$1" \
  --entrypoint /venv/bin/python3 "$image" -c '
import getpass, os, sys
import bcrypt

user = os.environ["NEW_USER"].strip()
if not user or ":" in user or "/" in user:
    sys.exit("Username must not be empty or contain : or /")
pw = getpass.getpass("Password for %s: " % user)
if len(pw) < 12:
    sys.exit("Use at least 12 characters.")
if pw != getpass.getpass("Again: "):
    sys.exit("The passwords do not match; nothing written.")
path = "/cfg/users"
lines = []
if os.path.exists(path):
    with open(path, encoding="utf-8") as f:
        lines = [l for l in f.read().splitlines() if l.strip() and not l.startswith(user + ":")]
lines.append(user + ":" + bcrypt.hashpw(pw.encode("utf-8"), bcrypt.gensalt()).decode("ascii"))
with open(path, "w", encoding="utf-8", newline="\n") as f:
    f.write("\n".join(lines) + "\n")
# Owned by the owner of the config folder (not root), group radicale (gid 2999 in the
# image), so Radicale reads it and no other account on the box does (code
# review 2026-12-24, finding 5; it was 0644).
st = os.stat("/cfg")
os.chown(path, st.st_uid, 2999)
os.chmod(path, 0o640)
print("Saved %s in config/users" % user)
'
