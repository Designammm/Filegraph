# Filegraph

**V01_17 — Public Testing Build**

Filegraph is a local-first file intelligence prototype. It turns a selected directory into an interactive graph and provides tools for inspecting file evidence, classification, relationships, and workspace organization.

This repository publishes the application source for testing. It is **not** a hosted web app, a production release, or a security certification.

## Current scope

- Interactive file graph and workspace navigation.
- File metadata and content evidence extraction.
- Classification proposals, tags, and human review.
- Relationships between files and project context.
- Workspace persistence, multiple workspaces, and JSON import/export.
- Scan checkpoints, pause/resume, and interrupted-scan recovery.
- Five-layer organization planning and filesystem operation workflows.

Feature presence in source does not certify every end-to-end workflow. Treat filesystem-changing operations as experimental and test them only against disposable copies of data.

## Requirements

- Node.js 22.12 or newer (Node.js 24 recommended).
- npm.

## Install

```powershell
npm ci
```

## Run locally

```powershell
npm run dev
```

Vite serves the development app at `http://127.0.0.1:3000`.

## Validate

```powershell
npm run lint
npm test
npm run build
```

## Production preview

```powershell
npm run build
npm run preview
```

The preview server uses `http://127.0.0.1:4173`.

## Important limitations

- This is an experimental testing build. Do not use it on the only copy of important files.
- Scan discovery can still use substantial memory on directories containing very large numbers of entries.
- A general-purpose Time Machine with full workspace snapshots and selective restore is not implemented.
- Browser storage is tied to the browser profile and origin. Export important workspaces and keep independent backups.
- The current repository does not provide a hosted deployment. Download the source and run it locally.

## Privacy and configuration

Standard local use does not require an API key or cloud account. Optional local model integrations should be configured only with a local service you control. Do not commit personal files, workspace exports, credentials, or local environment files.

## Project structure

```text
src/
  components/   User interface
  engine/       Scanning, classification, storage, relationships, and operations
  hooks/        Workspace orchestration
  tests/        Automated tests
  types/        Shared data models
docs/           Product and system documentation
```

## Status

V01_17 is published for public testing and feedback. Capabilities and limitations may change between versions. Review the source and validate behavior with representative test data before relying on it.
