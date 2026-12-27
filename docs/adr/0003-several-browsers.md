# 3. Several browsers: the daemon's own tab ids, and home by name

Date: 2026-12-27. Status: accepted.

## Decision

- **Tab ids are the daemon's.** Each browser numbers its tabs by itself, anew
  at every start, so one number can mean an agent's page in one browser and
  your mail in another. Agents see ids that are never used twice, each tied to
  one *run* of one browser *profile* (process, start time, profile). They are
  translated in one place, where frames cross to a browser.
- **Home is asked for by name**: `$SUTRADHAR_BROWSER`, `[browsers] home`, else
  the system's default browser. It is the one with your logins. Before, the
  browser that connected last won.
- **Never another browser in its place.** A browser that went away is waited
  for (10 s, an extension update), then it's an error. A name ("chrome") stays
  with its profile while that one is away.
- **An unknown outcome is said.** A limit, or a browser gone mid-step, answers
  "may or may not have happened". sutradhar repeats nothing marked `once`.

## Alternatives

- *`browser:tab` pairs in every call*: agents drop or mix them up, and a
  restart still reuses the number.
- *Falling back to any connected browser*: it goes on working, in the wrong
  account.

## Consequences

After a daemon restart no old id means anything: agents open their tabs again.
An extension older than 0.1.15 can't promise `once`; the daemon then clicks by
ref only and without the real mouse, or refuses.
