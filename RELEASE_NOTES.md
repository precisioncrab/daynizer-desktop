## Unreleased (for the next version; fold into its notes at release time)

- **Fixed: saving a contact could drop a detail a sync added meanwhile.** When a contact changed (by a
  sync, or in Thunderbird) while you were editing it in the Contacts tab, saving wrote every field of
  your edit over it, so a phone number or email address that arrived in between was lost. Now only the
  fields you changed are written, and values that arrived meanwhile are kept beside yours.
- **Fixed: a failed save of the clean-up history could leave the Contacts tab stuck.** The progress bar
  stayed and every clean-up button stayed greyed out until Daynizer was restarted. Now the tab always
  recovers, and a message says when the history couldn't be saved in full.
- **Pairing a phone: scan the QR code with Binary Eye.** The sync server's pairing QR code holds a
  `caldavs://` link. A phone camera does not open that kind of link, and DAVx5's own scanner does not
  read it. Settings > Sync Server, the standalone server's pairing page and the README now say to scan
  it with Binary Eye (a free QR scanner, on F-Droid and Google Play), which hands the link to DAVx5
  with the address, username and password filled in.
- **Fixed: a deleted task, event or contact could come back.** When the address Daynizer had stored
  for an item differed in form from its calendar's or address book's address (most often after the
  built-in sync server started on another port because the usual one was busy), the delete was
  dropped here and never sent, and the next sync brought the item back from the server. Now the
  delete goes to the address the server itself lists for the item in that sync, in the desktop app
  and the Thunderbird add-on. The same goes for edits, which were sent to the old address and failed
  on every sync. A delete for an item that is not in that calendar or address book is still never
  sent, and neither is one for an item that another list or address book here still uses (one
  server calendar connected twice), even when the two store its address in different forms.
- **Fixed (Thunderbird add-on): an edit made during a sync could be lost when Thunderbird closed.**
  To make syncing faster, 0.9.5 saves the add-on's data to disk at most every 10 seconds while a sync
  runs, and that also held back the tasks, events and contacts you added or changed meanwhile. Closing
  Thunderbird during a long sync (a big address book can take minutes) could lose them. Now every
  change you make is saved at once, sync or not, and a save that fails (a full disk) shows an error
  instead of looking saved; only the sync's own writes are still saved in batches.
- **Fixed: Merge multiple could call two contacts identical when only their labels differed.** Cards
  from Apple devices tie a label (Work, Home) to its phone number or address. Two cards with the same
  numbers but the labels the other way round started checked as identical, and merging deleted one of
  them, so which number was Work was lost for that card (Undo brought it back). Now such cards are
  listed as only looking alike, unchecked. The same fix is in Contacts Cleanup.
- **Thunderbird add-on: the testing aids that change the trial are only in test builds.**
  `daynizerDebug.setTrialStart()` and `pretendFree()`, and the messages behind them, are no longer in
  the build on Thunderbird Add-ons, so the 30-day trial can't be restarted from the console. Test
  builds (`npm run package:addon:test`) keep them.
- **Fixed: an edit made while a sync was sending that item could be lost.** If you changed a task,
  event or contact while a sync was uploading it, the sync recorded the upload as done and the newer
  change was never sent (the server and your other devices kept the older text). The same could
  happen when a sync brought in a change from another device while you were editing the item here.
  Now the change made meanwhile waits for the next sync and is sent then; when both sides changed,
  the usual rule applies (the server's version, and yours kept as a "conflicted copy"). An item
  moved to another list or address book while a sync was bringing changes in is left alone by that
  sync, and one moved while it was being sent ends up in its new list only. Desktop app and
  Thunderbird add-on.
- **Fixed: Merge into could lose an item the target's server refused.** Merging one list into another
  deleted the items from the first list's calendar before the second had them; an item the second
  server refused (too large, read-only calendar) was then gone from the server. Now an item's old
  server copy is deleted only once its new copy is stored (on the server, or here for a local list),
  and the merged list, with its calendar, is kept until then. The same holds for a task moved to
  another list, and for a contact moved to another address book; an item moved away and back before
  a sync simply keeps its server copy. Desktop app and Thunderbird add-on.
- **Fixed: an edit made on a phone to an item waiting to move could be lost.** While an item's new
  copy waits to be stored (its new list's server refused it, which can last days), the old copy stays
  in the old list, and phones and other devices still show and edit it. Once the new copy was
  stored, the old one was deleted with every change made to it meanwhile. Now, when the old copy was
  changed elsewhere after the move, both copies are kept, one in each list or address book, and the
  sync says so. A copy that was only written again with the same content (phones do that after a
  re-sync) is deleted as before, also when you edited the moved copy here since; Daynizer compares it
  with what the item held at the move. A spare copy can still be kept, never lost, for a move made
  before this update that is still waiting, and for a move made before an edit here had reached the
  server. An item you delete here is still deleted even if it was edited elsewhere. A reminder added
  or changed on the phone counts as a change too (one removed there doesn't, since some servers drop
  reminders on their own). Desktop app and Thunderbird add-on.
- **Fixed: an item moved back next to the copy kept in its old list could never be stored.** After
  both copies of a task or contact were kept (its old copy was changed on another device while the
  move waited), moving the moved copy back into its old list or address book failed on every sync
  ("Create failed", HTTP 412 or 409), and its copy in the other list was never deleted. Now it is
  stored there under a server name of its own, next to the kept copy, and the copy in the other list
  is deleted as planned. Desktop app and Thunderbird add-on.
- **A move that the new list's server refuses is said in plain words.** When a task, event or contact
  moved to another list or address book can't be stored there (too large for that server, a
  read-only calendar, a full server), the sync now names it, says why when the server's answer tells,
  and says that its old copy stays in the list it came from until then, instead of a bare "Create
  failed ... HTTP 413". A refused event used to show nothing at all. Desktop app and Thunderbird
  add-on.
- **A moved item's old copy that can't be deleted is said.** When the old copy of a moved task, event
  or contact was changed on another device into something Daynizer can't read, the server refused
  its delete without a word (for a task, at every sync, for good). Now the sync says which item and
  in which list the old copy is; it stays on the server, so nothing is lost. If you then delete the
  moved copy, that old copy is left on the server (Daynizer can't show it, so it never deletes it
  unseen), and the sync says so once. Desktop app and Thunderbird add-on.
- **Merge into and Copy to... read "both copies are kept" right.** Merge into now shows that message
  when one of its own syncs keeps both copies of an item (before, it was only in the sync log). When
  the merged list has to stay, it now says to check what is left in it before deleting it, instead of
  "Sync again later, then delete it", which would also have deleted a copy kept there. Copy to... no
  longer calls that message a change it couldn't send. Desktop app and Thunderbird add-on.
- **Fixed: changing an event's calendar left a second copy in the old one.** Picking another calendar
  for an event in the event panel kept its server copy in the old calendar, whose next sync brought
  it back. Now the event moves like a task does. Desktop app and Thunderbird add-on.
- **Fixed: moving a meeting to another calendar could cancel it for the others.** Moving an event that
  has an organizer or attendees (an invitation you got, or one you sent) to another calendar, in the
  event panel or by Merge into, deleted its old copy, and servers that send invitations (Nextcloud,
  iCloud, Google, Fastmail) then sent the attendees a cancellation, or declined the invitation for
  you. The moved copy has no attendees, since Daynizer doesn't keep them. Now the old copy of such an
  event stays in its old calendar, and the sync says so; you have two copies, and nobody is told
  anything. Desktop app and Thunderbird add-on.
- **Fixed: an item moved away and back could, rarely, come back twice.** When an item had moved out
  of a list twice before that list synced (once while a sync was sending it), moving it back kept one
  of its two old server copies and forgot the other, which the next sync brought back as a second
  item. Now the other copy is deleted as planned. Desktop app and Thunderbird add-on.
- **Delete and Merge into say what they delete on the server.** Deleting a synced list deletes its
  whole calendar on the server, events and items Daynizer can't read included. The confirmation now
  says so, and it also says when items moved out of that list (or contacts moved out of an address
  book being deleted) haven't reached their new place on the server yet, since their only server
  copy would go with it.
- **Fixed: Merge into could delete items Daynizer doesn't show along with the merged list.** Once the
  merged list was empty here, its calendar on the server was deleted with everything still in it:
  notes and journals from another app (jtx Board keeps them in calendars), events Daynizer can't
  read, and the old copy of a moved event that a phone had rewritten in such a form, whose waiting
  delete the sync had dropped without trying it. Now Merge into asks the server what the calendar
  still holds first, and keeps the list and its calendar, saying how many items are left, when
  anything is; a waiting delete is no longer dropped before it was tried. Desktop app and
  Thunderbird add-on.
- **Fixed (Thunderbird add-on): a new task could be made twice after a pause.** When Thunderbird had
  put Daynizer's background to sleep, the tab sent a change again if the first try went unanswered,
  even when the background had already made it. Now only reads and Sync are sent again; a change is
  sent once, after the background is awake. If the background stops answering in the middle of a
  change, the tab now says the change may not have been saved.
- **Fixed (Thunderbird add-on): connecting one calendar twice at once made two lists.** Two connects
  of the same calendar or address book at the same moment (a double click, or Copy to... while
  Settings connects) both found nothing linked yet and both made a list, so every task showed twice.
  Now they take turns and the second reuses the first's list.
- **Fixed: Undo of a contact the clean-up tools deleted.** Undo made a new contact from the old card,
  so the next sync deleted the contact on the server and the server refused the new one; one sync
  later it came back under another name, on every device. Now Undo brings the deleted contact itself
  back, before or after a sync, as long as the delete hasn't reached the server yet; an Undo clicked
  while a sync is sending deletes keeps what it brought back, here and on the server (the same for
  Undo of a deleted task or event). Desktop app and Thunderbird add-on.
- **Fixed: a contact brought back by Undo right after a move could stay on the server.** When Undo
  brought back a contact whose card was waiting to leave its old address book (the contact had just
  been moved to another one), the contact still counted as that move's leftover. Deleting it later
  then waited for the moved copy, for good if the other address book never stored it. Now it is a
  contact of its own, and its delete goes out at the next sync. Desktop app and Thunderbird add-on.
- **Fixed: Repair duplicates could drop an edit not yet sent.** Of two copies of one contact in an
  address book it kept the one edited most often, even when the other held a change still waiting
  for the sync. Now a copy with a waiting change is kept first. Desktop app and Thunderbird add-on.
- **Fixed (Thunderbird add-on): a new subtask could lose its parent on other devices.** When a new
  subtask and its new parent went to the server in the same sync and the subtask went first, the
  parent got another name on the server than the one the subtask pointed to, so on the phone and
  the desktop app the subtask stood alone. New tasks now get the same kind of server name as in the
  desktop app; tasks already on the server keep theirs.
- **Standalone server kit: the private key and the password file are private.** `make-cert.sh` run
  without root made the server's private key readable by every account on the box, and `add-user.sh`
  did the same with `config/users`. Now `make-cert.sh` asks to be run with `sudo` and writes nothing
  otherwise, and `config/users` is readable only by its owner and Radicale. A box set up before:
  the README's "Set up before 2026-12-24?" line has the four commands that fix it.

Daynizer v0.9.5

Changes since v0.9.4. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Fixed: deleting one of two copies of a contact, task or event could delete it everywhere.** In the
  Thunderbird add-on, two syncs could run at the same time and add every item twice, both copies
  pointing at the same item on the server. Deleting one copy (by hand, or by merging duplicates) then
  deleted the server's only copy, and the other copy disappeared at the next sync. Now a delete never
  removes the server's item while another copy here still uses it, in the add-on and the desktop app;
  the add-on runs one sync at a time; and the add-on removes such extra copies by itself before each
  sync, on this computer only, keeping the one with unsaved edits and its subtasks and reminders.
- **Fixed: a task, event or contact the server refused could disappear.** When a server refused an
  upload (a read-only calendar, a contact photo too large, the item changed on the server meanwhile),
  Daynizer still marked it as sent, and the next sync removed it here too, with no error. Now the
  refusal shows as a sync error and the item waits for the next sync.
- **Fixed: other ways a delete could reach the wrong place.** A delete waiting in a list that was then
  connected to another calendar is no longer sent to the old one; the same server item connected
  through two lists or address books is never deleted while the other still uses it; Undo of a new
  task after it synced no longer brings it back as a copy; the desktop's sync on quit waits for a
  running sync.
- **Fixed: a subtask could become invisible** when its parent task was removed by a sync while still
  on screen. It now shows at the top level, and a new subtask is never attached to a task that's gone.
- **Faster sync in Thunderbird.** The add-on saved its whole database after every item a sync
  brought in, so a new address book of 300 contacts took 7 minutes to fill. It now saves every few
  seconds during a sync and once at the end.
- **Copy to... syncs first.** It waits for a sync already running, then syncs the list or address book
  it copies, so changes made here that weren't on the server yet are in the copy. After the copy, only
  the new copy syncs (seconds, not the whole account), shown in the toolbar with its result.
- **Back up everything to one file.** File > Back up everything… saves a .zip with every address book
  as a .vcf file and every list or calendar as an .ics file, standard files any address book, calendar
  app or server can import. In the Thunderbird add-on it includes Thunderbird's own address books too.
  Merge multiple has a Back up first… button for the address books before a big merge.
- **Undo after Save takes back the new subtasks too.** Subtasks typed in the task panel before Save
  are part of that Save's Undo; Undo used to take back the edit and leave the subtask.
- **Restore from backup.** File > Restore from backup… takes the backup `.zip` as it is and brings back
  the address books and lists you tick, each as a new one on this computer. Nothing already in
  Daynizer changes. Steps are in the README under "Backing up and restoring".
- **Copy to...: name the new list or address book.** Copying into a new one now asks for its name,
  filled in with the original's name.
- **Contacts: merge many duplicates at once.** Contacts > Clean up > Duplicates > Merge multiple… lists every
  group with a checkbox. Identical cards (the same in every field) start checked: merging keeps one and
  deletes the copies. Cards that only look alike start unchecked; check one to merge it with everything
  kept, or Review it. Uncheck what you want left alone, click Merge, and Undo puts every card back.
- **Thunderbird add-on: Copy to... (Pro).** Right-click a list or an address book that is on a server
  and choose Copy to..., or use Settings > Accounts > Copy everything to..., exactly as in the desktop
  app: each item goes from server to server as it is, nothing on the old server changes and nothing on
  the new one is replaced. Part of Daynizer Pro (and the trial). Thunderbird has to trust both servers'
  certificates; if it doesn't yet, the dialog says how, and Allow access asks Thunderbird for access to
  a server when it is missing.
- **Thunderbird add-on: "NetworkError" now says what to do.** When Thunderbird won't connect to a
  server (most often a self-signed certificate it doesn't trust yet), Test connection, adding an account,
  finding calendars and address books, and Sync now give the steps to trust it, with your server's
  address filled in: Settings, Privacy & Security, Manage Certificates…, Servers, Add Exception….
- **A list deleted on another device no longer fails every sync.** When its calendar is gone from the
  server, the next sync makes it a local list here instead of showing "no longer exists on the server"
  each time. Every task stays, including changes that never synced. The list is marked "Deleted on
  server" in the sidebar until you right-click it and choose Keep as local list, Sync to (your account)
  to put it back on the server, or Delete. Daynizer checks the server's list of calendars first, so a
  wrong address or a server problem never does this. Deleting a list whose calendar is already gone no
  longer shows a server error.
- **Thunderbird add-on: Sync no longer fails with "Receiving end does not exist."** After a pause,
  Thunderbird puts the add-on's background to sleep, and the first request could arrive while it was
  waking up. The tab now waits a moment and tries again.
- **Removing an account asks what to do with its lists.** Settings > Accounts > Remove used to leave
  every calendar, task list and address book of that account behind as a local copy, which then had to
  be deleted one by one. Now it asks: remove them from Daynizer, keep them as local lists, or cancel.
  Disconnecting a calendar or address book (Not linked, then Save changes) asks the same. Nothing on
  the server changes either way.
- **Thunderbird add-on: Export a list** (right-click a list > Export) saves an .ics file, as on the
  desktop. Before, it failed with an error.
- **Thunderbird add-on: Repair duplicates** in Settings works, as on the desktop.
- **Thunderbird add-on: moving a task to another list takes its subtasks along**, as on the desktop,
  so they stay nested in Tasks.org and other apps.
- **Thunderbird add-on: About shows the version number.**
- **"Enjoying Daynizer?" message, about once a week.** A small bar at the bottom, never in the first
  30 days, that comes back a week after it is closed with the next of a few messages (leave a review,
  our other apps, and on the desktop also donating and Daynizer for Thunderbird). It never shows next
  to the trial or update bar. Turn it off in Settings > Notifications.
- **Settings now shows what happened.** Test connection, Find calendars, Find address books and
  Sync now put their answer in that account's own box, instead of one line at the very bottom of the
  page that you had to scroll down past the whole add-account form to find. Clicking them no longer
  looks like it did nothing. Test connection also reports a failure it used to drop silently.
- **Settings says why a server listed no calendars or address books**, instead of quietly showing 0.
  The reason is usually a self-signed certificate this computer hasn't been told to trust yet (tick
  Allow self-signed certificates on the Accounts tab) or a server it can't reach from this network.
- **Connect all.** On Calendars & Lists, and on Contacts, each account has a Connect all button at the
  top right that marks everything there as Connected in one click. Switch the one or two you don't
  want back to Not linked, then Save changes, so a server with a dozen lists takes one click and a
  couple of corrections instead of a dozen.
- **A warning while changes are saving.** Saving your connections starts a sync that can take a minute
  on a big account, and the whole of Settings is locked until it finishes. Every tab now says so, so
  going to Contacts mid-save no longer looks like its controls are broken, and clicking something that
  is waiting tells you it is still working instead of ignoring you.
- **Desktop: security update** to Electron 42.11.18 and newer copies of the libraries Daynizer uses.
- **Desktop: lighter sync log.** sync.log no longer copies every task and event with a reminder on
  every sync, so syncing does less disk work and the log keeps hours of history instead of minutes.
- **Standalone server setup fixed** (`server/standalone/`, for running Radicale on a Raspberry Pi, NAS
  or other always-on box): one container with Radicale's own https and a 10-year certificate, a real
  settings file, logins required, each user sees only their own lists, and every change is a git commit.
  Two helper scripts make the certificate and add users. Tested end to end.

---

Daynizer v0.9.4

Changes since v0.9.3. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Copy to... (desktop).** Right-click a list or an address book that is on a server and choose
  Copy to... to copy it to another account, for example from a Synology NAS to a Radicale server.
  Pick the account, then a new list or address book there (same name, color and kind) or an
  existing one. Each item goes from server to server exactly as it is, with its alarms, attendees,
  attachments, subtasks and other apps' details, and keeps its UID. Nothing on the old server is
  changed and nothing already on the new one is replaced: copying again only adds what is missing.
  A report at the end gives the counts on both sides and why any item failed. In Settings >
  Accounts, **Copy everything to...** does the same for every calendar, list and address book of
  an account.
- **Hide a list.** Right-click a list and choose Hide to leave it and its tasks and events out of
  the sidebar, the task views, the calendar and the Today pane on this computer. It keeps syncing.
  "N hidden" under the lists shows it again. Handy after Copy to..., so each item shows once.
- **New Task on right-click.** Right-click the empty space in the task list and choose New Task.
  It goes into the selected list, like Ctrl+N.
- **Fixed: Daynizer could crash while syncing with a Radicale server over https** ("A JavaScript
  error occurred in the main process", `assert(!this.paused)`). Sync and Copy to... now talk to
  every server through Node's own network client, which reports such trouble as a normal sync
  error instead of closing the app.

---

Daynizer v0.9.3

Changes since v0.9.2. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Calendar: tasks no longer hide behind multi-day events.** In month view and the week view's
  all-day row, a task on a day crossed by a multi-day all-day event (for example a week-long event
  that started on an earlier day) could be drawn underneath that event's bar and not show at all.
  Bars are now placed by start day first, so every task shows. Within one day the order is still
  tasks High, Medium, Low, None, then all-day events; a multi-day event that started earlier sits
  above that day's tasks.

---

Daynizer v0.9.2

Changes since v0.9.0. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Thunderbird add-on: servers over HTTPS only.** Thunderbird Add-ons requires every connection to
  a server to be encrypted, so the add-on no longer connects to plain http:// addresses. An account
  saved with one stops syncing and says how to switch: change the address to https:// (on a
  Synology NAS, port 5001 instead of 5000), and if Thunderbird doesn't trust a self-signed
  certificate yet, add it in Thunderbird's Settings under Privacy & Security, Security certificates,
  Manage Certificates…, Servers, Add Exception… Pairing links must be
  caldavs://. **The desktop app is unchanged** and still connects to plain http servers.
- **Contacts tab: right-click menus.** Rename, color, hide or delete an address book or label from
  its right-click menu, and hide address books and labels one at a time.
- **Color menus show the real colors**, one row of dots for lists, calendars, address books and
  labels, with the current color ringed; labels can have No color.
- **Import vCard into any address book or a new one**, with an optional label on each imported
  contact. Right-click a contact for Labels.
- **Thunderbird add-on: Thunderbird's mailing lists** show under their address book. Make a new one,
  add a contact from its details, open a list to tick who's on it, and right-click a list for New
  message or New Bcc message to this list.
- **Calendar: task priority shows.** A task with a priority has a dot in the priority color at the
  left of its bar, and the all-day area lists tasks High, Medium, Low, then None, with all-day
  events after them.
- **Right-click a list, calendar or address book to see where it syncs:** the top line names the
  server account (and its address), or says "Local only, not synced".
- **"Show only" works on the tab you're on.** Right-click a list, Show only "name" filters the
  Tasks tab or the Calendar tab, whichever is open (it used to change only the Calendar).
- **Right-click a list, Merge into…** moves every task and event (subtasks included) into another
  list, local or synced, then removes the emptied list, and its calendar on the server. Use it to
  combine two lists, or to move a list to another calendar or server. The emptied list is only
  removed once its old copies are gone from the server; if a sync fails, it stays and says so.
- **Right-click a local list, Sync to server…** makes a calendar with the list's name on your
  server and starts syncing the list to it.
- **Settings: "Additional list linking options" is gone.** Merge into… and Sync to server… replace
  it.
- **Clicking Sync syncs.** The Sync menu no longer opens a list with one item in it (Windows,
  Linux and the Thunderbird add-on; macOS keeps Sync > Sync Now, since every Mac menu needs a list).
  Ctrl+R still syncs on the desktop.
- **Fixed: the tick on done tasks showed as "âœ“"** instead of a check mark (since v0.8.10).
- **Thunderbird add-on: one permission fewer.** It no longer asks for "storage", which it didn't
  use (its data lives in its own database).
- Build tools updated (Vite 8).
- **Fixed: changing the built-in server's username during setup could delete your tasks and
  contacts.** Lists, calendars and address books that hold anything are now kept as local copies
  marked (local), and the server keeps them under the old username. Only empty ones are removed,
  and the old username's folder on the server is deleted only when it holds nothing at all
  (including anything a phone saved there).
- **Fixed: linking a list to a different calendar could delete its tasks and events** on the next
  sync. They now upload to the new calendar (the old calendar keeps its copies). Settings no longer
  offers "Add to" for a list that is already linked to another calendar; unlink it first.
- **Fixed: Undo after a delete had already synced did nothing, or brought back only some
  subtasks.** It now restores what is still there, keeps subtasks with their parent, and says when
  the rest was already deleted on the server.
- Deleted tasks and events no longer leave their reminders behind in the database.
- **Fixed: a task deleted on another device (Tasks.org, a phone) stayed in Daynizer**, and editing it
  later put it back on the server. It is now removed here on the next sync, unless you changed it
  here first.
- **Fixed: deleting a task only deleted one level of subtasks.** Sub-subtasks stayed hidden in the
  database and still synced to other devices with no parent. Delete and Undo now cover every level.
- **Fixed: deleting a list left its calendar events behind.** They kept showing in the calendar and
  could never sync. Deleting a list now removes its events too, and events left over from an
  earlier delete no longer show.
- **Fixed: an edit to a subtask could be lost.** If a subtask arrived before its parent and you
  edited it, the sync that later put it under its parent marked it as sent without sending your
  edit. It is now sent.

---

Daynizer v0.9.0

Changes since v0.8.10. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Thunderbird add-on: Thunderbird's own address books in the Contacts tab.** Their contacts show
  beside Daynizer's (Settings > Contacts can hide them), and the contact editor and every clean-up
  tool can change them; Thunderbird syncs them as it always does. A contact in two of Thunderbird's books with one
  contact ID can only be changed in the copy Thunderbird lets add-ons reach; the other copy is marked,
  and Clean up > In several books sorts such contacts out (mailing lists kept). Their mailing lists show under Clean up > Lists to labels and can become labels too. Every change can be
  undone from Changes.
- **No doubled contacts when Thunderbird and Daynizer sync the same address book.** A Thunderbird
  book that holds the same contacts as one of Daynizer's (told by contact ID) is hidden, so each contact
  shows once; the sidebar says so and can show it again. Thunderbird contacts are tagged with their book's name.
- **Lists to labels: a mailing list's members can move into another address book** (Thunderbird's or
  Daynizer's) with the label, like a whole address book's contacts, and the emptied list is deleted.
  Right-click a mailing list there to delete it. Undo brings it all back.
- **Delete Thunderbird address books:** right-click one in the sidebar (it asks first), or tick "then
  delete" when Lists to labels moves a whole book's contacts out. This can't be undone, and Undo won't
  run a change whose address book is gone.
- **The desktop app is unchanged from v0.8.10** apart from wording.

---

Daynizer v0.8.10

Changes since v0.8.9. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **The calendar stays where you scrolled it.** In a busy month scrolled down to a later week,
  clicking a task or event threw the grid back to the top, and a sync or a saved change could do
  the same. Now it stays put, and a click only moves the highlight.
- **Contacts clean-up tools, from Contacts Cleanup.** The Contacts tab's sidebar has new sections:
  - **Clean up:** Duplicates (check the cards that are the same person, pick what the merged card
    keeps, merge; "Not duplicates" hides a group for good), In several books (the same contact in
    two address books with one ID: link the copies, keep one with the other books as labels,
    separate them, or leave them), Phone numbers (one format, +1 555 123 4567, with a default
    country), Missing names, and Lists to labels (an address book becomes a label, and can move
    into another book).
  - **Chat:** Chat addresses: every contact with a phone number or chat address, JMP.chat
    addresses added from their numbers, and chat addresses other apps can't read (no xmpp:,
    X-JABBER, Google's x-apple:) fixed.
  - **More:** Changes, every change made there, each one can be undone (also Edit > Undo).
  These replace the old Merge duplicates screen. Pairs marked "Not duplicates" there are kept.
  Categories in the sidebar fold away with a click on their name.
- **Contact details you don't edit in Daynizer stay on the card.** Saving a contact used to
  rewrite the whole card from Daynizer's own fields, which dropped what Daynizer doesn't show: the
  marker that tells Google Contacts and iCloud a chat address is XMPP, a second phone type, Apple's
  custom labels, the PO box of an address. Now a card nothing changed on goes back exactly as it
  came, and an edited one keeps those details. Imported contacts keep their photo when they sync.
- **View > Contacts Sidebar…** chooses what the Contacts tab's left pane shows: address books,
  labels, each clean-up tool, the Chat items, More. Hiding one only takes it off the pane; nothing
  in your contacts or on the server changes, and ticking it again brings it back.
- **View > More from Precision Crab…** lists the other Precision Crab apps, each with a link.
- **Upcoming birthdays list each person once.** Someone in several address books showed up once
  per book. Now each birthday and anniversary is listed once.
- **Show several address books or labels at once.** In the Contacts tab, Ctrl+click (Cmd+click on
  a Mac) an address book or label to add it to what's shown, or to take it out, the same as lists
  in Tasks and Calendar. A plain click still shows just that one.

---

Daynizer v0.8.9

Changes since v0.8.8. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Windows tells you when an update is ready.** Daynizer already downloaded updates quietly and
  installed them the next time it fully quit, which could be days away while it sits in the tray.
  Now a bar at the bottom says which version is ready, with Restart now, What's new and Later, and
  the tray menu gets a "Restart to update" item. It also checks for updates twice a day while
  running, not only at start.
- **"Restart to update" restarts Daynizer** when it's set to stay in the tray or the built-in sync
  server is running. Before, it only hid the window. Unsynced changes are synced first.

---

Daynizer v0.8.8

Changes since v0.8.6 (v0.8.7 was a Thunderbird add-on update only, listed below). Daynizer remains
beta, pre-1.0, keep a backup of anything important.

- **Timed tasks show on the right day in the calendar's month view.** In the Americas, a task due
  in the evening (from 8 PM on in US Eastern summer time, earlier further west) was drawn on the
  next day. Its stored date and time were right; only the day it was drawn on was wrong. The same
  went for "Start date only".
- **The Today panel shows evening tasks and events on their own day.** They were missing from
  Today and showed up a day late, and a task due last night counted as due today, not overdue.
- **Today & Overdue and the "Due" filter no longer include tomorrow's all-day tasks** in the
  Americas.
- **All-day tasks and events from the server keep their date** in Europe, Asia and Australia.
  They were saved one day early. Items already saved early are corrected the next time they change
  on the server; check any you rely on.

---

Daynizer v0.8.7 (Thunderbird add-on only)

- **The Daynizer button in the left sidebar no longer goes missing** after Thunderbird restarts.
  It came back only once the Daynizer tab was open again or you clicked the toolbar button.

---

Daynizer v0.8.6

Changes since v0.8.5. v0.8.5 came out for Windows and macOS only, so on Linux and in the Thunderbird
add-on this is the first release with its changes too (listed below). Daynizer remains beta,
pre-1.0, keep a backup of anything important.

- **Settings no longer opens at every start** on builds without the built-in sync server (the
  Flatpak from the Daynizer Flatpak repository before this release). It opened to the Sync Server
  page with no "Got it" button to dismiss it.
- **Deleting something that changed on another device no longer fails forever.** If a task, event
  or contact was edited elsewhere (on your phone, say) after the last sync, the server refused the
  delete with "HTTP 412" and Daynizer retried the same way at every sync. Your delete now wins.
- **Deleted contacts no longer come back** when the server couldn't delete them right away. They
  are now retried at the next sync, like tasks and events.

---

Daynizer v0.8.5

Changes since v0.8.4. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Light mode.** View > Theme now has Match System (the default), Light Mode and Dark Mode, in
  the desktop app and the Thunderbird add-on. Match System follows your computer's setting (in
  Thunderbird, Thunderbird's own theme) and switches with it. The choice is saved on each computer.
- **Linux and macOS tell you when an update is out.** Windows already updates itself; on Linux and
  macOS, Daynizer now checks for a newer release when it starts (and twice a day while running)
  and shows a bar at the bottom with how to update: GNOME Software, KDE Discover or
  `flatpak update` for the Flatpak, the `apt install` command for the .deb, or the release page.
  "Later" hides it until the next version.
- **The auto-updating Flatpak includes the built-in sync server again.** Since v0.8.0 the Flatpak
  from the Daynizer Flatpak repository was built without it (the one attached to each GitHub
  release had it).
- **Linux packages now state their license** (GPL-3.0-or-later). The .deb showed "unknown" before.
- **Pick a contact's address book at the top of the contact form.** The Address book field was at
  the bottom and only appeared with more than one book; it's now the first field and always shown,
  so a new contact's book is easy to set.
- **Moving a contact to another address book no longer leaves a copy behind.** A contact already
  synced to the server was re-downloaded into its old book on the next sync. It is now removed from
  the old book and uploaded to the new one.

---

Daynizer v0.8.4

Changes since v0.8.3. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Fixed repeating events showing an hour off after a daylight-saving change.** A weekly 4 PM
  meeting created in winter showed at 5 PM in summer on the calendar. Repeats now keep their clock
  time. Completing a timed repeating task had the same drift and is fixed too.
- **Show several lists at once, and save them as a view.** Click a list in the sidebar to show
  only that list; Ctrl+click (Cmd+click on Mac) to add more lists or take one away. This works on
  the Tasks tab and the Calendar tab, which each keep their own selection. On the Calendar tab,
  clicking a list in the sidebar now narrows the calendar to it, and the List filter is a checkbox
  list (tick to add a list, click a name to show only that one). The Calendar tab has a Save view
  button too, and saved views (renamed from "Filters") work from either tab: a view brings its
  lists and category to whichever tab you open it on. Views you saved before carry over.
- **Filter bars stay on one line.** On a narrow window (or a Thunderbird tab) the filters on the
  Tasks and Calendar tabs no longer stack onto extra rows; their labels shorten instead (for
  example "Tasks: Start–Due" becomes "T: S–D"). Open a filter to see its full choices.
- **Hide the filters you don't use: View → Filters.** Untick a filter to remove it from the
  toolbar. A hidden filter still applies, and you can change its setting in the same window.
  The Calendar's Month/Week/Day picker counts as a filter, and the calendar now remembers it
  between launches.
- **View → Saved Views.** Open any saved view, or save the current one, from the menu. Saved views
  now also remember which filters are hidden, the Tasks sort order, and the calendar's
  Month/Week/Day.
- **New tasks and events go into the list you have selected.** With a list selected, anything you
  create lands in it (with several selected, the first one you picked); with All selected, it goes
  to your default list from Settings. This now also holds for File → New Task (Ctrl+N), which
  ignored the selection, and for new tasks made on the Calendar tab, which used the Tasks tab's
  selection instead of the calendar's.
- **Choose what each tab shows when Daynizer opens.** Settings → Calendars & Lists has a default
  Tasks view (All Tasks, Today & Overdue, or a saved view) and a default Calendar view (same as
  last time, All lists, or a saved view).
- **Thunderbird add-on: reminders now pop up as notifications.** Turn them on in Settings →
  Notifications; Thunderbird asks once for permission to show notifications. Reminders show while
  Thunderbird is running, and clicking one opens Daynizer on that task or event. In the add-on the
  Settings pane no longer shows the desktop-only tray and start-at-login options.
- **Thunderbird add-on: importing contacts from a vCard (.vcf) file works.** Choose file & import
  now opens a file picker; before, it failed with an error.

---

Daynizer v0.8.3

Changes since v0.8.2. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **A simple way to schedule "the first Saturday of every month" style events.** Repeats now has a
  "Monthly (specific weekday)" option with plain position/weekday dropdowns (First/Second/Third/
  Fourth/Last, Sunday-Saturday), instead of needing to know RRULE syntax. Custom RRULE is still there
  for anything this doesn't cover.
- **Fixed a task jumping back to its old date** when you dragged it on the calendar and then saved
  changes (like making it repeat) from the open details panel.
- **Search now finds subtasks.** A subtask matching the search (title, notes, or tags) is shown under
  its parent, and collapsed parents expand while a search is active.

---

Daynizer v0.8.2

Changes since v0.8.1. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Deleting an address book now also removes it from the server**, when the book is linked to one
  (matching how deleting a calendar/task list already worked). If the server refuses the collection
  delete (some DAViCal/Synology setups return 405), the book is still removed here and you get a
  specific message saying the server copy is still there, instead of a generic warning that always
  showed up before regardless of whether a server was even involved.
- Installers and the About dialog now say "Precision Crab" instead of "Arlis" for the
  publisher/copyright line.

---

Daynizer v0.8.1

Changes since v0.8.0. Daynizer remains beta, pre-1.0, keep a backup of anything important.

- **Locale-aware calendar and dates.** The calendar week now starts on the correct day for your region instead of always Sunday, and fixes
  a real bug: a date-only task due "today" could show as due *yesterday* and get marked overdue,
  in any timezone west of UTC.
- **Manual override for the week-start day:** Settings → Calendars & Lists → "First day of the
  week" lets you pick a specific day instead of following your OS's region automatically. Takes
  effect as soon as you close Settings, no restart needed.
- **Fixed the in-app "Full connection guide" link** (Settings → Sync Server) and the equivalent
  links in the README and GitHub issue template, they pointed at a URL that didn't match where
  the guide is actually published.

---

Daynizer v0.8.0: built-in sync server

Changes since v0.7.0. Daynizer remains beta, pre-1.0, keep a backup of anything important.

## Built-in sync server: new, on by default, fully optional

Don't have a CalDAV/CardDAV server? Daynizer can now host its own, a bundled, zero-config
CalDAV/CardDAV server that Daynizer runs and supervises for you, so your tasks, calendar, and
contacts sync across your devices **without a third-party account** (Synology, Nextcloud, a NAS, or
any cloud).

- **Optional: you don't have to use it.** It's on out of the box so sync works with zero setup, but
  you can turn it off in **Settings → Sync Server** any time and point Daynizer at your own
  CalDAV/CardDAV server instead.
- **Nothing to configure.** On first run Daynizer creates its own "Built-in server" account with a
  default Calendar and Contacts, and the server just runs.
- **Runs in the background.** It starts with Daynizer, keeps running in the tray when you close the
  window, and can start hidden at login. The tray shows when a device last synced.
- **Works with any client:** it speaks standard CalDAV/CardDAV, so DAVx5, Tasks.org, Apple Calendar,
  and Thunderbird all connect to it.
- **Secure by default (HTTPS).** Self-signed TLS, so Tasks.org's direct CalDAV, which refuses plain
  HTTP on modern Android, connects over `caldavs://`. You approve the certificate once.
- **QR pairing.** Settings → Sync Server shows a QR code, scan it with DAVx5 on Android and your
  phone is connected, then add Tasks.org (or OpenTasks) for the task lists.
- **Windows Firewall helper.** A one-click button opens your firewall so other devices on your Wi-Fi
  can reach the server.
- **Add another Daynizer fast:** paste a pairing link into the new "Have a pairing link?" field on
  the Add Account form to fill in the address, username, and password in one go.

**Not included in the Thunderbird add-on.** The add-on has no server component on any platform,
regardless of this flag, it stays a pure CalDAV/CardDAV client, same as before.

## Platform notes

- **Windows, Linux, and macOS (both Apple Silicon and Intel)** all ship the server in this release.
- Bundles [Radicale](https://github.com/Kozea/Radicale) (GPLv3) as a separate process, see
  [`server/THIRD-PARTY-LICENSES.md`](https://github.com/precisioncrab/daynizer-desktop/blob/main/server/THIRD-PARTY-LICENSES.md)
  for the full list of bundled components and their licenses.
- Want a dedicated always-on server instead of running Daynizer itself somewhere (a Raspberry Pi,
  Proxmox, a NAS)? See
  [`server/standalone/`](https://github.com/precisioncrab/daynizer-desktop/tree/main/server/standalone)
  for a ready-to-run standalone Radicale + Docker setup, including its own offline QR-pairing page.

## Notes

- macOS builds are ad-hoc signed, not notarized, Gatekeeper blocks the first launch (right-click →
  Open, then confirm). Windows builds are unsigned, SmartScreen may warn (More info → Run anyway).
- Bug reports and feature requests are welcome on the
  [issue tracker](https://github.com/precisioncrab/daynizer-desktop/issues), bugs and feature
  requests now have separate templates there.
