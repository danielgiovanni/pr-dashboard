# PR Dashboard

One page that sorts every open PR you're involved in by **what you need to do next**, on desktop and phone.
Static HTML/JS, no build step, no server, no third-party scripts. Try it with fake data: `index.html?demo`.

## Columns

| Column | Rule |
|---|---|
| **Needs review** | You're a requested reviewer and haven't reviewed yet |
| **Re-review** | Review re-requested, **or** the author pushed new commits / replied since your last review (merge-from-main commits are ignored; after you *approved*, new commits alone don't count) |
| **My PRs** | Yours. Action items first: changes requested, CI failing, merge conflict, threads awaiting your reply, then *ready to merge* |
| **Waiting on author** | You reviewed and nothing new has happened |
| **Parked** | You parked it with a note (optionally until a date), or it has a label matching `on-hold\|freeze\|blocked\|do not merge` (editable in ⚙) |

A parked PR returns to its normal column on its *resume on* date. If something happens while it's parked, it shows an **Activity since parked** badge.

Cards are sorted by **last updated, newest first**. Switch to *Priority* (longest waiting first) in ⚙ Settings.

## Notes
Notes and park state are saved to a **secret gist** in your account called `pr-dashboard-notes.json`, so every device sees the same notes. The dashboard creates the gist on the first save and finds it again by that filename. A secret gist is unlisted, but anyone with its URL can read it, so don't put confidential things in notes. You can switch to *This browser only* in ⚙.

## Setup (once per device)

1. Open the page, click **Paste tokens…** and paste two fine-grained tokens from <https://github.com/settings/personal-access-tokens/new>. Make a separate pair for each device so you can revoke one on its own, and set an expiry date.
   - **PR token** (reads your PRs): *Resource owner* = your org (it may need admin approval), *Repository access* = All repositories.
     Repository permissions, all **Read-only**: Pull requests, Contents, Commit statuses, Actions.
   - **Notes token** (syncs notes): *Resource owner* = **your personal account**, *Repository access* = Public repositories (read-only). Account permission: **Gists: Read and write**.
     It has to be separate because a token owned by an org can't be given gist permissions: gists belong to your personal account.
   - Alternative: one **classic** token with `repo`, `read:org`, `gist`, authorized for SSO, in the PR token field. Leave the Notes token empty. It's simpler, but `repo` grants write access.
2. Optional: under ⚙ add a filter such as `org:MY-ORG`.
3. On a phone, use *Share → Add to Home Screen* so it opens like an app.

The tokens stay in that browser's `localStorage` and are sent only to `api.github.com`; a Content-Security-Policy blocks every other destination. To remove them, use **⚙ → Forget token on this device**, or revoke them on GitHub.

## Deploy to GitHub Pages
Push these files to a repo, then go to *Settings → Pages → Deploy from a branch → `main` / root*. The code has no secrets or org names in it, so a public repo is fine.

## Refresh
Loads when you open the page and when you press **Refresh**; there is no auto-refresh. The top bar shows when it was last refreshed. One refresh costs about 1 GraphQL request (around 100 of your 5,000 points per hour).
