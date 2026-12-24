# Standalone Radicale, for a dedicated always-on server

Daynizer is a **desktop app**. It bundles an optional built-in sync server so it works with no setup if
you don't already have one. If you want a server that runs 24/7 on its own hardware (a Raspberry Pi, a
Proxmox VM or LXC, an old laptop, a NAS with Docker), run a **standalone** copy of
[Radicale](https://github.com/Kozea/Radicale) there and point Daynizer, your phone and anything else
at it.

Radicale is the easiest standalone CalDAV/CardDAV server to set up (if you already have a Synology, its
own Calendar and Contacts apps need no install at all; see the main
[README](../../README.md#connecting-a-caldav--carddav-server-synology-nextcloud-)). Any other standard
CalDAV/CardDAV server (Baïkal, Nextcloud, Xandikos, DAViCal, SOGo) works with Daynizer too.

This folder is a ready-to-run Docker Compose setup with one container:

- **https from Radicale itself**, with a self-signed certificate valid for 10 years. Trust it once per
  device; it doesn't change, so clients don't warn again. Modern Android (Tasks.org's direct CalDAV,
  some DAVx5 setups) refuses plain http, so https isn't optional if a phone is involved.
- **Logins required** (`config/users`, bcrypt) and **each user sees only their own** calendars, task
  lists and address books (`config/rights`).
- **Every change is a git commit** in `data/collections/`, naming the user who made it, so any change
  can be looked at or undone.

The same setup (Radicale 3.9, this config, rights file and history hook) runs on a Synology NAS for
Daynizer's author; this folder is that setup made general.

## Prerequisites

Docker with the Compose plugin, and `openssl` (Debian, Ubuntu, Raspberry Pi OS and Synology DSM 7 have
it). On Raspberry Pi OS, Debian or Ubuntu:

```
curl -fsSL https://get.docker.com | sh
```

## Setup

Copy this folder to the box and run every command from inside it. If your user isn't in the `docker`
group, prefix the `docker` commands and `sh add-user.sh` (which runs Docker itself) with `sudo`.

1. **Make the certificate**, with the box's LAN IP (add a host name after it if you use one):

   ```
   sudo sh make-cert.sh 192.168.1.20
   ```

   Run it with `sudo` (or as root): the key then belongs to Radicale's own user and no other account
   on the box can read it. Without root it stops and writes nothing. It prints the certificate's
   SHA-256 fingerprint. Write it down: clients show it when they ask you
   to trust the certificate, and it should match.

2. **Create a user** (asks for the password twice, at least 12 characters):

   ```
   sh add-user.sh alice
   ```

   Repeat for each person. Each gets their own private calendars and address books.

3. **Start it:**

   ```
   docker compose up -d
   ```

   After about 30 seconds, `docker compose ps` should say `healthy`.

4. **Point clients at `https://<box-ip>:5232/`**, the same address for CalDAV and CardDAV. In Daynizer:
   **Settings > Add account**, put that address in both the CalDAV URL and CardDAV URL fields, with the
   username and password from step 2, and click **Test connection**. The first connection needs
   **Allow self-signed certificates** ticked (see the main README's self-hosted https note).

5. **Phone and other apps:** same address, same login. See the main README's "Other servers" section for
   the address forms (`https://<box-ip>:5232/` or `https://<box-ip>:5232/<user>/`).

## Phone pairing (QR code)

Open [`pairing.html`](pairing.html) in a browser. It works as a plain local file, no server needed.
Fill in the address, username and password, and it shows a QR code for DAVx5 the same way Daynizer's own
built-in server does. **Read the warning on that page first:** the QR code and link carry the password in
plain text. Scan it once; don't keep it as a screenshot or send it anywhere.

**Scan it with Binary Eye** (a free QR scanner, from F-Droid, also on Google Play), then tap the link it shows. DAVx5 opens
with the address, username and password filled in. Do not use the phone camera or DAVx5's own scanner:
a camera app does not open a `caldavs://` link, and DAVx5's own scanner only reads `davx5://setup?config=...`
codes. If the scan does not work, type the address, username and password into DAVx5 by hand
(**+ → Login with URL and user name**).

## Users and passwords

- **Change a password:** run `sh add-user.sh <name>` again. It replaces that user's line.
- **Remove a user:** delete their line from `config/users`. Their data stays in
  `data/collections/collection-root/<name>/` until you delete it.

Radicale reads `config/users` on each login, so no restart is needed. Changing a password is also how
you cancel an old pairing link or QR code you're not sure stayed private.

## Sharing a calendar or address book

By default nobody sees anyone else's collections. To share one, add a section to `config/rights`
above `[root]`; the file has an example. Radicale reads it on every request, no restart needed.

## History and undo

Every change is a commit in `data/collections/`. To look at it:

```
docker exec -it daynizer-radicale sh -c "cd /data/collections && git log --stat | head -50"
```

Any git tool can restore an older version of a file there. Stop the container first
(`docker compose stop`) before changing files by hand, then start it again.

## Browsing it directly

Radicale has its own small web page. Open `https://<box-ip>:5232/` in a browser and log in to see,
create or delete collections. Useful for troubleshooting, not needed for normal use.

## Backups

Everything is plain files: `config/` (settings, users, certificate) and `data/` (all calendars,
tasks and contacts, plus their git history). Back up this whole folder.

## If something is wrong

- **`docker compose logs radicale`** shows Radicale's own messages. A wrong password shows as a failed
  login; a missing certificate or unreadable key shows at startup.
- **Container keeps restarting:** most often `config/cert.pem` or `config/key.pem` is missing (run step
  1) or the key isn't readable by Radicale (uid 2999 in the container):
  `sudo chown 2999:2999 config/key.pem` and `sudo chmod 600 config/key.pem`.
- **Rootless Docker or Podman:** uid 2999 inside the container is another number on the box, so the
  key from step 1 (owned by the box's uid 2999) can't be read. Take it back, then hand it over from
  inside the container's user namespace: `sudo chown "$(id -u)" config/key.pem`, then
  `podman unshare chown 2999:2999 config/key.pem` (Podman), or with rootless Docker
  `docker run --rm -v "$PWD/config:/cfg" --entrypoint chown <the image in docker-compose.yml> 2999:2999 /cfg/key.pem`.
- **Set up before 2026-12-24?** An older `make-cert.sh` run without root left the private key readable
  by every account on the box, and `add-user.sh` did the same with `config/users`. Fix both once:
  `sudo chown 2999:2999 config/key.pem`, `sudo chmod 600 config/key.pem`, `sudo chgrp 2999 config/users`,
  `sudo chmod 640 config/users`.
- **Every login fails:** check `config/users` exists and has a `name:$2b$...` line for that user.
- **New IP address:** delete `config/cert.pem` and `config/key.pem`, run step 1 with the new IP,
  `docker compose restart`, and trust the new certificate on each device.

## Updating

The image version is pinned in `docker-compose.yml` (`tomsquest/docker-radicale:3.9.0.0`), so updates
happen only when you choose. Change the tag to a newer one from
[the image's tags](https://hub.docker.com/r/tomsquest/docker-radicale/tags), then:

```
docker compose pull && docker compose up -d
```

Your data, users and certificate aren't touched by an image update.
