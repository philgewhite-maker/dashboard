# Two-stage changes: shipping something every device needs

For any change to stored data that older code would misread or undo (a renamed
key, a moved field, a list that leaves the document). Devices are never
reloaded together, and some stay closed for weeks, so nothing may depend on it.

**The server's format floor does the waiting, not a person.** Every sync
request carries `format=N` (`SYNC_FORMAT`, `js/sync/selfhost.js`). `sync.php`
keeps the lowest format still allowed in `dashboard-data.format`; below it,
`sync.php` and `records.php` answer 426 and the old build can neither read nor
write. The first up-to-date device to save raises the floor. It never goes down.

## The pattern

| | What the build does | When |
|---|---|---|
| Stage 1 | Reads both shapes, writes the **old** one, asks for floor N | As soon as a device loads the build |
| Stage 2 | Moves the data and writes the **new** shape | Only once `formatReached(N)` is true: the server has confirmed older builds are shut out |

Both stages ship in one deploy. A device that has been closed for a month gets
426 on opening, keeps its unsent edits on disk, reloads itself into the current
build, then merges and sends them.

## Steps

1. Raise `SYNC_FORMAT` to N, and `$MAX_FORMAT` in `server/sync.php` to N. The
   server file goes up first: with the old limit the floor is not raised, and
   stage 2 simply never starts (safe, but nothing happens).
2. Read both shapes everywhere the value is used.
3. Put the move behind `if (formatReached(N))`. Make it a pure function of the
   record, with ids and values that come out the same on every device, and safe
   to run twice.
4. Run the same function over the stored baselines before any merge (`sync-base`
   in autosync.js, `state.base` in recordsync.js). Without that, an unsent edit
   to the moved field looks like a clash and the server's value wins.
5. Take a local copy (`takeCopy`) before the move.
6. Test three devices: current, one build behind, and one with an unsent edit
   that missed the whole change.
7. Remove the old-shape reading in a later deploy. No hurry: nothing below N
   can write.

## When the code itself is what has to go

Personal details in this public code can't wait behind `formatReached`: the code is readable the moment it ships. So
the two stages are two deploys, and the gate is "the server holds the copy", not the format floor.

1. Deploy 1 copies the values from the code into the saved data when they are missing (same result on every device) and
   reads them only from there. Keep the saved keys as they are: nothing older misreads them, so no `SYNC_FORMAT` bump.
2. Check that the server holds the copy (`storeHolds` in recordsync.js).
3. Deploy 2 deletes the values from the code. A device that missed deploy 1 gets them by sync; the private details file
   (`js/privatedata.js`) is the fallback.

Worked example: v1052 (copy, with the check shown on screen) and v1055 (delete), for the schools, room rules and home area.

Old commits still hold the values until the repository's history is replaced.

## Rules

- Never gate stage 2 on a date, a build number seen, or "all devices reloaded".
- A roll-back of the app must keep the current `SYNC_FORMAT`, or the rolled-back
  app shuts itself out. Put the number into the older code before deploying it.
- A bump briefly pauses sync on any open older tab until it reloads. Don't bump
  for a routine deploy.
- Server-side writers (`agent-write.php`, the NAS agent) are not app builds and
  have no format. If they touch the moved field, they must accept both shapes
  before the bump.
- Changing a secret is the same idea without the floor: accept old and new,
  move each device over, then retire the old one (Settings lists when each
  device was last used).
