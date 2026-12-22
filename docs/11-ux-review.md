# UX unification: phone design becomes the base for every screen

Goal: one responsive layout per screen, built mobile-first, with copy a bandmate understands. Sections stay private to each user, and there is no copying between users (decided 2026-12-22).

## A. Quick fixes for bandmates (no restructuring)
- Wording pass: Transpose (not Shift), "Up to speed" (not Readiness), Undo rep and Mark clean, "not played in 2 weeks" (not cold), "No recording yet" (not bind/needs audio), "My settings · Reset to band default", speeds not "rungs" ("Next speed 85%", "Faster now", "Speed-ups"). The "· Upload" half is deferred: there is no route to attach audio to an existing song (routers/songs.py takes audio only when the song is created; PATCH has no audio), and a member cannot upload, so the row says only "No recording yet" until that endpoint exists
- One app name in all on-screen text (sign-in, join, dashboard, tab title)
- Tuning optional when creating a setlist and adding a song ("No tuning / not sure", chosen over "Not set" as plainer for a bandmate). A song with no tuning is shown as "not transposed" / "transposed +2", never as the server's "E standard" placeholder (`tuning_known: false`)
- Hide Devices for anyone without a device; put it in the ⋯ menu. Exception, kept deliberately: without a device it stays a small "Devices" entry beside Sign out (not a primary item), because #/devices is where the first device is paired and where the one-off "Move your local library here" import lives. It is a working page, not a device feature shown disabled; the device controls themselves stay hidden
- Router error screen (Reload / Back to setlists) instead of a blank page; style "No such page"
- Members: "Only <owner> can add songs to this setlist"
- Autoplay hint: "Tap Play to start" when the browser blocks audio
- One confirmation dialog everywhere (no window.confirm/alert, no double asks)
- Desktop practice: visible "? shortcuts" hint

## B. Shared components
- web/ui.css: top bar (‹ back · title · ⋯), list row, sheet, buttons, card, field, menu
- Move each screen's styles to these classes; delete the position-based (nth-child) phone overrides in mobile.css
- One phone breakpoint shared by all screens (fix the 760 vs 900 mismatch)

## C. One song screen
- Base: section list with Practice buttons, the add-section wizard, Advanced folded, ⋯ menu for history/delete
- Wide screens add the waveform/lane editor panel; drag-to-create still works
- Tempo and volume settings on both; retire song-mobile.js as a separate fork

## D. One practice screen
- Drop the 1920×1080 scaled design; fluid layout from the phone version, sized up with clamp() on desktop

## E. Dashboard as a list
- Phone-style rows on every width, ⋯ menu on desktop, "Not started" instead of 0% bars

## Verification
- Node tests in web/tests updated and extended test-first; full pytest + ruff pass
- Nothing driven in a real browser: list what stays unverified for Paolo
