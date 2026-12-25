/** Merge into (mergeList in App.tsx), once the source list holds nothing here:
 *  whether its calendar on the server may be deleted with it. That delete takes
 *  everything still in the calendar, also what Daynizer never lists or can't
 *  read (notes and journals from another app, events with no master, an old
 *  copy another device rewrote), which the user never saw here. So the server
 *  is asked first (`serverItems`, a listing of the calendar), and the list and
 *  its calendar are kept when anything is left or the listing fails (review of
 *  round 5, R5-2). Returns null when the source may be deleted, else what to
 *  tell the user. A local list has no calendar: null. */
export async function mergeSourceKept(
  source: { name: string; caldav_account_id?: string | null; caldav_calendar_url?: string | null },
  targetName: string,
  serverItems: (accountId: string, calendarUrl: string) => Promise<number>
): Promise<string | null> {
  if (!source.caldav_account_id || !source.caldav_calendar_url) return null;
  let left: number;
  try {
    left = await serverItems(source.caldav_account_id, source.caldav_calendar_url);
  } catch (err: any) {
    return `Moved into "${targetName}". "${source.name}" is kept, here and on the server: Daynizer couldn't check that its calendar is empty (${err?.message || err}). Sync again later, and check "${source.name}" in another app before you delete it.`;
  }
  if (left === 0) return null;
  const items = left === 1 ? "1 item" : `${left} items`;
  const them = left === 1 ? "it" : "them";
  return `Moved into "${targetName}". "${source.name}" is kept, here and on the server: its calendar still holds ${items} that Daynizer doesn't show (notes or journals from another app, for example, or events it can't read), and deleting "${source.name}" would delete ${them} too. Check ${them} in another app first.`;
}
