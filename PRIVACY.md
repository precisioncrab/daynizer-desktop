# Daynizer privacy and data

_Last updated: 2026-12-13. Applies to the Daynizer desktop app (Windows, macOS, Linux)._

Daynizer has no account with us, no tracking, no analytics, no ads and no crash reporting. Precision Crab never receives your tasks, events, contacts or passwords. Your data stays on your computer and on the servers you choose to connect.

## What is stored on your computer

Everything lives in Daynizer's data folder:

- Windows: `%APPDATA%\tasks-desktop`
- macOS: `~/Library/Application Support/tasks-desktop`
- Linux: `~/.config/tasks-desktop` (Flatpak: `~/.var/app/com.precisioncrab.daynizer/config/tasks-desktop`)

In that folder:

- **Your data:** tasks, lists, calendar events, contacts, address books, labels and settings, in a local SQLite database (`tasks-desktop.sqlite3`).
- **Account details:** for each CalDAV/CardDAV account, its name, server addresses and username, plus the password (see below).
- **Sync logs:** `sync.log` (and one older copy) record sync activity and errors, such as server addresses, list names and item counts, to help you troubleshoot. They stay on your computer and are never sent anywhere.
- **Built-in sync server (if turned on):** its calendars and address books in the `sync-server` folder, its settings, a self-signed certificate, and its password, stored as a bcrypt hash for the server.

Uninstalling Daynizer leaves this folder in place so your data isn't lost by accident. Delete the folder to remove everything.

## Passwords

- **Your CalDAV/CardDAV account passwords** are encrypted with your operating system's protection: Windows DPAPI, the macOS Keychain, or the Linux secret store (GNOME Keyring or KWallet). On a Linux system with no secret store, the password is only lightly obscured in the local database, not truly protected.
- Passwords are sent only to the server they belong to, when Daynizer signs in to sync.
- **The built-in sync server's password** is kept in Daynizer's local database so Daynizer can show it (and the pairing QR code) when you set up your phone or other devices.

## What is sent over the network, and to where

Daynizer only connects to:

1. **The CalDAV/CardDAV servers you add.** It sends and receives your tasks, events and contacts with your username and password, to sync them. This goes directly from your computer to your server (Nextcloud, Synology, Radicale, Baikal or another), never through Precision Crab. Use an `https://` address for an encrypted connection.
2. **GitHub, to check for updates.** On Windows, the updater downloads release information and new versions from `github.com/precisioncrab/daynizer-desktop` about every 12 hours. On macOS and Linux, Daynizer asks GitHub's API for the latest version number about every 12 hours and shows a notice if there is a newer one. These requests send only what any web request sends (your IP address, and the app version in the request). GitHub's own privacy statement applies to them.
3. **Links you click.** Links such as "More from Precision Crab" or the license page open in your web browser only when you click them.

On Linux, Electron (the framework Daynizer is built on) may download a spell-check dictionary for your language from Google's servers the first time you type in a text field.

## The built-in sync server

If you turn it on, Daynizer runs its own CalDAV/CardDAV server (Radicale) on your computer, so your phone and other devices can sync with it over your local network:

- It listens on your computer's network (port 5232 by default) and requires the username and password shown in Settings > Sync Server. It uses https with a self-signed certificate.
- On Windows, Daynizer can add a Windows Firewall rule for it, for private networks only, after asking for permission.
- Your data on it stays in Daynizer's data folder on your computer. Nothing on it goes to Precision Crab or any cloud service.
- You can turn it off at any time in Settings > Sync Server.

## Telemetry

None. Daynizer does not collect usage statistics, crash reports or any other telemetry, and has no code to send them.

## Thunderbird add-on

Daynizer for Thunderbird is a separate product with its own listing on addons.thunderbird.net. This page covers the desktop app.

## Questions

Open an issue at https://github.com/precisioncrab/daynizer-desktop/issues.
