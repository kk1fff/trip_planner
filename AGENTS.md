# Instructions for coding agents

This file is for any coding agent working in this repo (Claude, Codex, Antigravity, or others).
Use the generic words "agent" / "AI agent" in code, UI text, docs and commit messages. Don't name
a specific product unless the text is really about that product.

## Testing: prefer local, avoid GitHub CI

GitHub CI is a limited resource. Run checks locally whenever possible:

- `npm run typecheck`
- `npm test` (unit tests)
- `./e2e/run.sh [spec names]` for Docker e2e; add `--update` only when a screenshot change is intended

Rules for CI:

- Verify locally first. Push a branch only when the local checks are green.
- One push per PR where you can. Don't push to re-run, to "see if it passes", or to iterate. Fix and
  re-test locally, then push once.
- Don't poll or re-trigger CI. Wait for the one run, once.
- Squash-merge with `[skip ci]` in the message when the change was already verified locally.

## Workflow

- Have a separate agent review each PR before merging; merge PRs one at a time.
- Don't retry a stalled deploy blindly. Check the current deploy config before picking an image tag.
