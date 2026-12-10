# Claude usage reading going stale: what's behind it and fixes outside the app

## Where the reading comes from

The dashboard can't read Claude usage itself: `get_usage` only exists inside a
Claude Code session. Readings come from two scheduled tasks in the Claude
desktop app on this PC:

- `claude-subscription-usage-check`: weekdays, at 00–03, 07–10, 12, 16 and
  19–23 UK time.
- `claude-subscription-usage-check-weekend`: weekends, at 00–03, 08, 11, 14,
  17 and 20–23.

Each run calls `get_usage`, then runs `post-usage.sh`, which writes
`claudeSubscriptionUsage` into the `agent-write.php` mailbox. The next
dashboard device that collects the mailbox (`js/sync/agentstaging.js`) copies
the reading into the synced data and clears the mailbox.

## Why it goes stale (checked against the task's run history, 10 Dec 2026)

1. **The PC was off or asleep, or the app was closed.** No runs at all between
   4 Dec 23:11 and 9 Dec 21:11 UTC (apart from one weekend run on 6 Dec), so
   the dashboard showed a reading several days old. This is the main cause.
2. **A run fails while the 5-hour limit is used up.** The 01:11 UTC run on
   10 Dec failed with "You've hit your 5-hour limit", which is exactly when
   the reading matters most.
3. **There are gaps in the schedule on purpose.** On weekdays there are no
   runs at 11:00, 13:00–15:00 and 17:00–18:00, and weekend daytime runs are
   every 3 hours. Up to about 4 hours old is normal.
4. **"Local vs other client" (my reading of your note, not confirmed).**
   `get_usage` reports usage for the whole account, so use on your phone or the
   web is included. It just isn't reported until the PC's next run. Nothing
   suggests a run only counts this PC's usage.

When the PC is on, the pipeline works: the runs at 07:11, 08:11 and 09:11 UTC
on 10 Dec all posted with HTTP 200.

## What changed in the app (`js/features/settings.js`, Claude usage summary)

- Shows when the reading was taken (the time and how long ago), where it comes
  from, and that it covers the whole account.
- Shows a warning in red once the reading is over 4 hours old, giving the
  likely causes above.
- Once the 5-hour window's reset time has passed, the old percentage is
  labelled out of date instead of showing "resets in due now".

There is no fallback inside the app: the browser has no way to read usage.

## Proposed changes outside the app (not made; all optional)

1. **Run while the limit is used up.** Nothing needs changing in the task: a
   run that fails on the limit just tries again the next hour. Adding
   `11, 13-15, 17-18` to the weekday cron would shorten the gaps, at a small
   cost in usage per run.
2. **Run somewhere that's always on.** The QNAP's `home-agent` could run the
   reading on a timer, if Claude Code (CLI) were installed there and signed in
   to the same account. That needs Claude Code installed and signed in
   (`claude login`) on the NAS, and a cron calling a one-line prompt. It isn't
   done here because `home-agent/*` holds your uncommitted work.
3. **The secret is in the posting script.** `post-usage.sh` contains the
   agent-write secret in plain text (in
   `~/.claude/scheduled-tasks/claude-subscription-usage-check/`, outside the
   repo). That's acceptable on this PC, but if the secret is ever changed this
   script needs updating too, or the readings stop with HTTP 401. Consider
   having it read `C:\Users\philg\OneDrive\Claude\.claude\agent-write.env`
   instead.
