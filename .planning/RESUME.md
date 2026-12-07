# Resume — Bible Storying Kenya app

**Paused:** 2026-12-07 · **Reason:** 1.0.1 live on both stores; no active task
**Phase/Task:** Between phases. Phase 11 (1.0.1) is complete; only client-side items remain open
**Tree:** clean · **Last commit:** f48b925 planning: Ben notified of 1.0.1

## State
- iOS 1.0.1 READY_FOR_SALE (still unlisted); Android 1.0.1 (vc 4) live on production. Ben has been told.
- APK device checks passed (lock-screen artwork, mini-player hide, pinned image, Send Feedback).
- Nightly content run: pipeline now keeps `generatedAt` when the fingerprint is unchanged (fb29f6d), so no-op nights should no longer commit or redeploy Pages.
- No open REPORTS.md items.

## Next action
1. Check the Actions history (`gh run list --workflow content-update.yml`) for the first nights after 2026-12-07: unchanged nights should show `changed=false` with no "update bundle" commit.
2. Otherwise wait on the client items in PROGRESS.md (360p film master, story 25 scripture ref, story 31 cloth art).

## Gotchas
- A Pages deploy that fails with "No artifacts named github-pages" is a GitHub timing glitch. Don't re-run the same run (the stale artifact makes it fail with "Multiple artifacts"); dispatch a fresh run with `gh workflow run content-update.yml`.
- Store status: no helper script in the repo. ASC key MJ2A5MH3KV (issuer ff442907-b72c-4ffa-a2d6-e526a6569aa1), app 6816198255; Play key /Users/jamisonhill/.google-play/obed-works-play-publishing.json.
- Nightly content commits land on main daily; `git pull --rebase` before pushing.
