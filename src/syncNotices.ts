/** A sync message that is a notice, not a failure: the sync kept both copies
 *  of an item that was changed on another device after it was moved to another
 *  list or address book (written by the three delete loops in
 *  electron/caldav.ts and electron/carddav.ts, and the add-on's ports, all with
 *  this wording), or of a moved event that is a meeting (meetingKeptMessage,
 *  review of round 5, R5-1). Nothing was lost; the user only has two copies to
 *  look at (review of round 4, minor). */
export function isKeptBoth(msg: string): boolean {
  return /, so both copies are kept: /.test(msg);
}
