## Summary

Describe what this PR changes and why.

## Related issues

Closes #<!-- issue number -->

## Type of change

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] New feature (non-breaking change that adds functionality)
- [ ] Breaking change (fix or feature that changes existing behavior)
- [ ] Documentation only
- [ ] Build/CI/tooling

## Checklist

- [ ] `npm run lint` passes with no errors or warnings
- [ ] `npx tsc --noEmit` (or `npm run compile`) passes
- [ ] `npm test` passes
- Does this change affect users (behavior, UI, commands, settings, shipped files)? Tick one:
  - [ ] **Yes.** I bumped the version with `npm version <x.y.z> --no-git-tag-version` and added a `## [x.y.z] - YYYY-MM-DD` section to `CHANGELOG.md` that describes only what users notice
  - [ ] **No, internal only** (docs for contributors, CI/CD, tests, tooling, dev dependencies). No version bump and no changelog entry
- [ ] The change preserves the read-only principle: the extension never writes
      to AI-DLC framework files or any user project files it only reads

## How was this tested?

Describe the testing you performed (manual steps, test workspace, etc.).

## Screenshots

If this changes the UI (views, webviews, graph, timeline), include before/after
screenshots.
