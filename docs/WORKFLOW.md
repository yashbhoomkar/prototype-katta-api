# How we work

Work is tracked in **GitHub Issues** on this repo. There is no Jira.

## Milestones, labels and states

**Milestones** group the work:

1. Backend foundation
2. Deploy and operations
3. Library content
4. Frontend
5. Launch

Every issue belongs to one milestone.

**Labels:**

- `api`, `web`, `ops`, `content`: which part of the system it touches;
- `owner-action`: only an owner can do it (GitHub settings, secrets, DNS, the VPS);
- `decision`: needs a choice before work can start;
- `security`, `dependencies`, `ci-cd`, `bug`.

**States:**

- **Open, nobody assigned:** ready to pick up.
- **Open and assigned:** someone is working on it.
- **A linked PR is open:** in review.
- **Closed:** the PR is merged into `main`. It closes by itself when the PR says `Closes #12`.

For a board view, create a GitHub Project for the org (Projects → New → Board) and turn on its **Auto-add** workflow for this repo. New issues then appear on it by themselves.

## One issue → one PR

1. **Pick** an open issue and assign it to yourself.
2. **Branch:** keep branches to a minimum. Each session works on one branch and keeps one PR open at a time. After a squash-merge, that branch is brought up to date with `main`.
3. **Commit** in small steps with clear messages.
4. **Open a PR** into `main`:
   - its body says `Closes #11`;
   - CI must be green;
   - CODEOWNERS asks both owners for a review, and one approval is enough.
5. **Squash-merge.** The issue closes by itself.

## Rules

- **No direct pushes to `main`.** The Free plan can't enforce it on a private repo, so it's on us.
- **No secrets in issues, PRs or chat.** That includes connection strings, keys and passwords, even partly. Name the secret (`DATABASE_URL`) instead.
- **Record decisions** in the issue. When a decision shapes the code, also add it to `docs/adr/`.
- **Keep PRs small:** one issue's worth of change. If a PR grows, split the issue.
