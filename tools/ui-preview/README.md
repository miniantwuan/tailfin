# UI preview

Renders the app's web build against fake data and screenshots every main screen
at iPhone size. Used by the UI auditor and before any UI change is called done.
The fixture data lives in `fixture-server.mjs`; extend it when screens need new endpoints.

```bash
cd app && EXPO_OFFLINE=1 CI=1 npx expo export --platform web --output-dir ../.preview/web
node tools/ui-preview/fixture-server.mjs .preview/web 8100 &
node tools/ui-preview/capture.cjs http://localhost:8100 .preview/shots
```

`capture-report.cjs` takes only the "Report a problem" shots (song, episode and movie forms, small
screens); run a second fixture server with `FIXTURE_PROBLEMS_FAIL=1` and pass `--fail` for the inline error.

`capture-settings.cjs` takes only the Settings shots (the list, the screens behind its rows, a small
screen and a tablet) and prints whether each row opens its screen.

`capture-report-tv.cjs` does the same for the TV preview (the report panel from a movie and an episode).

Songs are silence of each song's own length (made by the fixture, no files needed), so music really plays:
positions move and songs end. `FIXTURE_NO_AUDIO=1` makes every song answer 404, for the "song that can't
play" path. `capture.cjs` turns Resume listening off (it reloads the page many times and expects an empty
player); `capture-resume.cjs` covers it.

The web build is a preview only. Gestures, blur, haptics and audio differ on real
phones, so anything that depends on them still needs a check on a device.
