# PR Review Plus

Gerrit-style GitHub pull request review in **Kiro** and **VS Code**. Everything runs on a local mirror of the repo, and your comments go straight to GitHub.

## Features
- **Revisions like patch sets:** view the PR as of any revision, what changed between two revisions, or the same while ignoring rebases (`git range-diff`).
- **Conflict resolution:** how the conflicts of each merge commit were resolved (`git show --remerge-diff`).
- **Single commits:** pick a commit from the Commits list to see only its own changes.
- **Commit graph:** the PR's branch next to its base branch.
- **Files with Viewed checkboxes:** each file opens in the editor's own side-by-side diff. Viewed is kept locally and resets when a later revision changes the file.
- **Comments, posted to GitHub:** see review comments on their lines, reply, or add new ones on any revision or single commit (not in a comparison between revisions). Outdated comments show on the revision they were written on.
- **Clear sources:** every view says whether its data comes from **GitHub** or from the **local mirror**.

## Use
1. Open the **PR Review** view in the activity bar.
2. Paste a PR URL (🔗), or add a repository (+) and pick an open PR.
3. A repository you haven't downloaded yet has a **Download** button. It is cloned into `~/github-plugin-repos-mirror/<owner>/<repo>.git` (setting `prReview.mirrorRoot`). Your own clones are never touched.

GitHub access, in this order: a token set with **PR Review: Set GitHub Token** (kept in the editor's secret storage), the editor's GitHub sign-in, then the GitHub CLI's login (`gh auth token`; setting `prReview.useGhCliToken`). Without any of them GitHub allows 60 requests an hour. Posting comments needs `repo` access.

## Install
- **Kiro:** `kiro --install-extension pr-review-plus-<version>.vsix`
- **VS Code:** `code --install-extension pr-review-plus-<version>.vsix`
- **Build the .vsix:** `npx @vscode/vsce package`

## License
MIT
