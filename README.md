<p align="center">
  <img src="media/logo.png" width="112" alt="PR Review Plus logo">
</p>

<h1 align="center">PR Review Plus</h1>

<p align="center">
  <b>Gerrit-style GitHub pull request review in Kiro and VS Code.</b><br>
  Revisions, single commits, conflict resolution, a commit graph, Viewed files and GitHub comments, with real git on a local mirror.
</p>

<p align="center">
  <img alt="Kiro" src="https://img.shields.io/badge/Kiro-supported-8250df">
  <img alt="VS Code" src="https://img.shields.io/badge/VS%20Code-%5E1.90-1f6feb">
  <img alt="Runs git locally" src="https://img.shields.io/badge/git-local%20mirror-2ea043">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue">
</p>

---

Long reviews on GitHub's website are hard. You lose track of what changed between pushes, merge commits hide how conflicts were resolved, and there's no real editor.
PR Review Plus brings the review into the editor. Diffs, file contents and history come from **git on a local mirror** of the repo. The PR, its revisions and its comments come from **GitHub**, and your comments go straight back to it.
Every view says which of the two it uses.

The screenshots below are from public [cli/cli](https://github.com/cli/cli) pull requests.

## Features

### Files, diffs and Viewed
Each changed file opens in the editor's own side-by-side diff. Tick **Viewed** as you go. The tick is kept locally and clears when a later revision changes the file again.

![Files and diff](media/screenshots/review.png)

### Revisions, like patch sets
Every push of a PR is a revision. View the PR as of any revision, or what changed from revision *i* to the latest, side by side.
**Ignoring rebases** shows only the author's own edits, also side by side: revision *i* is replayed onto the latest revision's base (`git merge-tree`), so changes a rebase brought in drop out. A file that conflicts on replay is marked. **Commit by commit** shows the same comparison as `git range-diff` text.

![Revision picker](media/screenshots/revisions.png)

### Single commits
Pick a commit in **Commits** to see only its own changes. **Whole PR** switches back.

![A single commit](media/screenshots/commit.png)

### Comments, posted to GitHub
Review comments show on their lines, and you can reply or start new threads on any revision or commit. They are posted to the PR on GitHub. Outdated comments show on the revision they were written on.
A comment started while viewing a single commit begins with a link to that commit and its title, so readers on GitHub know which commit it is about.
In a comparison between revisions, a comment becomes a general PR comment: it names the two revisions, the file and line, quotes the line, and links to that spot in GitHub's comparison of the two revisions. It shows on its line again when the PR is reloaded.
Next to **Comment on GitHub** there are two more buttons, like GitHub's Write / Preview:
- **Preview** shows exactly what will be posted, header included, as GitHub renders it.
- **Rephrase with AI** suggests clearer wording. The request includes the PR (link, title, description and changed files), what you're viewing, and the code around the commented line. It uses the editor's language model, or else `kiro-cli` (non-interactive, with no tools), or else it opens the chat with the prompt ready to paste. Setting: `prReview.rephraseWith`.

Your text stays as an editable draft in the thread until you post it.

To start a comment with its header already written, so you can see and edit it, right-click a line and choose **PR Review: Comment Here (with template)**, or press ⌘⌥C. In a comment box, ⌘⇧T inserts the same header.

Formatting shortcuts in the comment box, as on GitHub (the editor has no room for a toolbar there):

| Shortcut | Inserts |
|---|---|
| ⌘G | a `suggestion` block holding the commented line, ready to edit |
| ⌘⇧H | heading `### ` |
| ⌘B / ⌘I | **bold** / _italic_ around the selection |
| ⌘⇧8 / ⌘⇧7 | bulleted / numbered list item |
| ⌘Enter | Comment on GitHub |

![Comments](media/screenshots/comments.png)

### Commit message, like Gerrit's COMMIT_MSG
The file list starts with **Commit Message**: the message of the commit or revision you're looking at, opened like a file (in a comparison, the two revisions' messages side by side).
Comments on it are posted to GitHub as general PR comments that quote the line, and they show on that line again when the PR is reloaded.

### Commit graph
The PR's branch next to its base branch, down to where they joined.

![Commit graph](media/screenshots/graph.png)

### Conflict resolution
For each merge commit, how its conflicts were resolved: the merge result compared with git's own automatic merge (`git show --remerge-diff`).

![Conflict resolution](media/screenshots/conflicts.png)

## Get started
1. Install the extension (see below) and open the **PR Review** view in the activity bar.
2. Paste a PR URL (🔗), or add a repository (+) and pick one of its open PRs.
3. If the repository isn't downloaded yet, click **Download**. It is cloned once into `~/github-plugin-repos-mirror/<owner>/<repo>.git` (setting `prReview.mirrorRoot`) as a bare partial clone. Your own clones are never touched.

### GitHub access
The extension tries these in order: a token set with **PR Review: Set GitHub Token** (kept in the editor's secret storage), the editor's GitHub sign-in, then the GitHub CLI's login (`gh auth token`; setting `prReview.useGhCliToken`).
Without any of them, GitHub allows 60 requests an hour. Posting comments needs `repo` access.
If an org with SAML single sign-on rejects the token, the error shows the command that fixes it: `gh auth refresh -h github.com`.

## Install
PR Review Plus is installed from a `.vsix` file that you build from this repository. It works in Kiro and in VS Code 1.90 or later.

**Requirements**
- Node.js and `npx` (any version; see the note for Node 18 or older).
- `git` on your `PATH`. The extension uses it for the local mirror.
- The `kiro` or `code` command-line tool.
  - Kiro: `kiro` is usually in `/usr/local/bin`.
  - VS Code: run **Shell Command: Install 'code' command in PATH** from the Command Palette.

**1. Get the code and build the package**

```sh
git clone https://github.com/vladimiraerov/pr-review-plus.git
cd pr-review-plus
npx --yes @vscode/vsce package --allow-missing-repository
```

This creates `pr-review-plus-<version>.vsix` in the repository root.
On Node 18 or older the current `vsce` fails at startup. Run it with a temporary Node 22 instead, which leaves your installed Node unchanged:

```sh
npx --yes -p node@22 -p @vscode/vsce -c 'vsce package --allow-missing-repository'
```

**2. Install it**

```sh
kiro --install-extension pr-review-plus-<version>.vsix --force   # Kiro
code --install-extension pr-review-plus-<version>.vsix --force   # VS Code
```

`--force` replaces an already installed version. You can also install from inside the editor: in the Extensions view, open the `…` menu and choose **Install from VSIX…**.

**3. Check that it's installed**

```sh
kiro --list-extensions --show-versions | grep pr-review-plus   # use code for VS Code
```

The output should be `vladimiraerov.pr-review-plus@<version>`.

**4. Load it**
If the editor was open during the install, run **Developer: Reload Window** from the Command Palette, then open the **PR Review** view in the activity bar. For first use, see [Get started](#get-started).

**Updating:** `git pull`, then repeat steps 1, 2 and 4.

**Uninstalling:**

```sh
kiro --uninstall-extension vladimiraerov.pr-review-plus   # or: code --uninstall-extension ...
```

## Development
- Plain JavaScript with no build step and no dependencies: `src/extension.js` (views and commands), `src/mirror.js` (git), `src/github.js` (GitHub API), `src/graphLayout.js`.
- `node test/smoke.js cli cli 15089` exercises the mirror and GitHub layers.
- `test/suite.js` runs inside the editor: `kiro --extensionDevelopmentPath=. --extensionTestsPath=$PWD/test/suite.js`. Set `PR_REVIEW_DRYRUN=1` to record comments instead of posting them.

## License
MIT
