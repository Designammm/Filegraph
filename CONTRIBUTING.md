# Contributing

## Before making changes

- Read the project README and the manifesto in `docs/`.
- Keep user data, exported workspaces, credentials, and local environment files out of commits.
- Preserve migration compatibility and human-authored workspace decisions.

## Validate changes

Run the checks relevant to your change:

```powershell
npm run lint
npm test
npm run build
```

For changes to persistence, migrations, scanning, or file operations, add coverage for realistic existing workspaces and failure cases.

## Pull requests

Describe the user-visible behavior, important data or migration implications, and the checks you ran. Clearly identify incomplete workflows or known limitations.
