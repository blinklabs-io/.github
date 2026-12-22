# .github

This is a special repository. Editing `/profile/README.md` updates the landing
page for the `blinklabs-io` GitHub organization.

## Organization profile dashboard

The profile combines hand-written project information with a generated public
activity dashboard.

- `profile/README.md` is the organization landing page. Edit content outside
  the `PROFILE_STATS` markers normally. The workflow owns everything between
  those markers.
- `scripts/update-profile.mjs` reads GitHub's weekly contributor statistics for
  public, non-fork, non-archived, non-empty repositories and generates the
  dashboard.
- `profile/assets/` contains the generated light/dark-aware SVG graphics.
- `profile/data/activity.json` records the generated totals and the inclusion
  rules behind them.
- `.github/workflows/update-profile.yml` refreshes the dashboard daily and can
  also be run manually.

The dashboard excludes this `.github` repository so its daily refresh commit
does not inflate Blink Labs activity. Project totals include automation, while
the contributor leaderboard excludes bot accounts.

Run the local checks with:

```sh
node --test scripts/update-profile.test.mjs
GITHUB_TOKEN=... node scripts/update-profile.mjs
git diff --check
```

Do not hand-edit generated SVG files or `profile/data/activity.json`; update the
generator and rerun it instead.
