# 4. One checkpoint, right before input goes out

Date: 2026-12-27. Status: accepted. Builds on 2.

## Decision

A step is judged twice: when its element is found, so the user is asked before
anything moves, and again in one place (`checkpoint` in
`extension/src/background/act.ts`) right before every click or key is sent,
whatever step it came from, `os_input` included. The second look asks the page
what is *really* at that point, or has the focus, through embedded pages and
shadow roots. Enter in a form's field is judged as its submit button. What
can't be seen into is not pressed.

## Why

Judging what a step *names* left a way around for each new kind of step: a key
aimed at a heading goes to the focused pay button, typing on a button clicks
it, a frame is pressed by its middle, a page moves its buttons while the user
decides. The 0.1.15 review found eleven; closing them one by one, it found
more.

## Consequences

One more question to the page per click or key (a few ms). In Firefox and Zen
the press itself looks once more, in the same breath, at the element it lands
on. One act at a time runs in a tab. While the address bar has the keyboard, a
page still names its last field as focused, so real keys typed there can be
refused on a login page: use `navigate` instead. A frame that is
turned or skewed can't be pressed from outside; a ref from inside it works.
