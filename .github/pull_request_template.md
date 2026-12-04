## Summary

<!-- What does this change do, and why? Link the issue it fixes, for example "Fixes #123". -->

## How to test

<!--
Steps a reviewer can follow to see the change working, or to confirm the bug is fixed.
For a bug fix, the reproduction steps from the issue are ideal: show that they fail before this change and pass after.
If a sample project or script is needed, link it here.
-->

1.
2.

## Tests

<!-- New or updated tests, and what they cover. For bug fixes, include tests for the edge cases around the bug, not only the exact reported case. If something is not covered by automated tests, say why. -->

## Checklist

- [ ] `yarn lint` and the relevant tests pass locally
- [ ] User-facing behavior changes are documented in `website/docusaurus/docs`
- [ ] Database schema changes include migrations for both SQLite and PostgreSQL
- [ ] Changes to the longtail addon bump its version in every consumer
- [ ] No secrets, tokens, or personal data in code, tests, fixtures, or screenshots

<!-- Delete checklist items that do not apply. -->

## Screenshots

<!-- For UI changes in the desktop app, web app, or plugins. Delete this section otherwise. -->
