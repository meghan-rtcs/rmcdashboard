# RMC Dashboard

AppFolio dashboard for operations, leasing, team performance, and CEO View.
The app lives in this directory. Sign-in and other secrets come from the
process environment — **`.env.example` is the full reference**. Do not commit
real values.

## Sign-in

| Gate | What it unlocks |
| --- | --- |
| `DASHBOARD_PASSWORD` | The dashboard. Password only, no username. Cookie `rmc_auth`. |
| `CEO_PASSWORD` | CEO View and the Team Performance prompt, after the dashboard sign-in. Checked on the server (`/api/ceo/unlock`). |
| `OWNER_PASSWORD` | Separate owner sign-in (`/owner-login.html`, cookie `rmc_owner`): KPI settings, frozen quarters, labor edits, and the owner scorecard. Unchanged by staff sign-in. |
| `RTCS_STAFF_PASSWORD` | Optional. Username `rtcs` plus this password opens a full session on the same `rmc_auth` cookie: every tab, drill-down, and action, with CEO View, Team Performance, and the owner-gated actions already open. No second prompt and no owner cookie. |

Leave `RTCS_STAFF_PASSWORD` empty to disable staff sign-in. The sign-in page
then stays password-only, and existing dashboard and owner cookies keep
working. The staff token is not the dashboard token, so turning the variable
on does not sign anyone out.

`server/lib/rtcsStaff.js` is that optional sign-in. An empty or unset
`RTCS_STAFF_PASSWORD` makes it a no-op.

## After deploy

Add `RTCS_STAFF_PASSWORD` to the server environment next to the other
passwords (the hosted file is `/etc/rtcs/rmc.env`). Do not commit it. Then
`git pull`, `npm install`, and restart the dashboard process.
