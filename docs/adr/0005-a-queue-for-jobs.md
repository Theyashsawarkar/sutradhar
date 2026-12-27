# 5. A queue for jobs that nobody watches

Date: 2026-12-28. Status: accepted.

## Context

Work that runs by itself in the user's browser (posts with their hour, a daily run) used to start whenever its timer
fired. Two at the same second opened two browsers, and one died in the middle of the other's work; a job that ran before
sutradhar was up failed and was gone. Agents a person talks to never caused any of this.

## Decision

- **Jobs are queued, live agents are not.** They work at once, in their own tabs, as before.
- **An accepted job ends done, or the user is told.** One file per job in `~/.local/state/sutradhar/jobs`, changed whole
  (written, fsynced, renamed). `sutradhar job add` needs no daemon: it links the file into place, so an id is taken once,
  and a daemon that starts later finds it.
- **One at a time**, posts with their hour before background work, then the oldest. The next starts only when the last
  run's unit is really over, not while it still stops.
- **systemd runs them**, so a restart of the daemon ends no job, and a job has a time limit. The unit's own last step
  writes the result, after a kill or a timeout too. A result counts only for the run it names.
- **What a result means:** 0 is done. 75 says nothing irreversible happened: again after 1, 5, 15, then every 30 minutes.
  A crash, a time limit or no word at all counts as a try too. The last try tells the user, with Retry.
- **What keeps a job from starting costs no try**: no browser, a full disk, the desktop not up. After ten minutes the user
  hears why, once. A browser is opened once, then only watched for; again after half an hour at the earliest.
- **Stop and Take over hold the queue**, written down, until the user carries on.
- **No timer while nothing waits or runs**; else a look each minute, so suspend, a clock that jumps and a lost message do
  no harm.
- The owner of a job says whether its work is done. The queue only points at it.

## Consequences

- `job add` runs a command as the user, so it's a command-line tool only, never offered to agents over MCP.
- A second lane (two jobs at once on different sites) isn't built; it would be worth it when due jobs really wait.
- Tested with every row of the tables on a clock of our own (`tests/unit/jobs.test.ts`), and with real units and a daemon
  that is killed (`tests/e2e/jobs.test.mjs`).
