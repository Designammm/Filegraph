# Filegraph

**BRAUN // GRAPH-01** is an evidence-driven file knowledge graph. It explores relationships between files, projects, topics, and working context through an interactive graph interface.

The current application is built with React, TypeScript, and Vite. Workspace data is handled by the browser application; review the implementation and its limitations before relying on it for sensitive or irreplaceable archives.

## Features represented in the current source

- Interactive file graph and typed graph relationships.
- Classification dimensions, tags, and manual links.
- Workspace persistence, multiple vaults, and JSON import/export.
- Evidence extraction, classification proposals, and review queues.
- Workspace schema migration and recovery support.
- Optional local Ollama classification support.

These items describe code-level capabilities. They do not certify that every workflow is complete or production-ready. See [`docs/FILEGRAPH_MANIFESTO_BILINGUAL.md`](docs/FILEGRAPH_MANIFESTO_BILINGUAL.md) for product principles and known implementation boundaries.

## Requirements

- Node.js 22.12 or newer.
- npm.

## Setup

```powershell
npm install
```

## Development

```powershell
npm run dev
```

Vite serves the app at `http://127.0.0.1:3000`.

## Quality checks

```powershell
npm run lint
npm test
npm run build
```

## Run a production build locally

```powershell
npm run build
npm run preview
```

The preview server uses `http://127.0.0.1:4173`. On Windows, `Launch-BraunGraph.bat` builds the app and opens the local production preview in Microsoft Edge.

## Configuration and privacy

- Do not commit API keys, `.env.local`, personal files, or exported workspace data.
- `.env.example` documents configuration placeholders supplied with the project. Confirm which values are used by the current source before configuring a deployment.
- Optional Ollama integration is intended for a local service. Review endpoint validation and network behavior before changing its configuration.
- Browser storage belongs to the browser profile and origin. Clearing browser data can affect locally stored workspaces; export important workspace data regularly.

## Project layout

```text
src/
  components/   User interface components
  engine/       Scanning, classification, storage, relationships, and workflow logic
  tests/        Automated tests
  types/        Shared TypeScript data models
docs/           Product manifesto and project documentation
```

## Project status

Filegraph is under active development. Treat this repository as a working project, not a release or security certification. Validate behavior with representative data before using it for important file operations.

## ⚠️ Development & Testing Notice

Filegraph is currently under active testing. Core features are operational, but the following capabilities are not yet enabled:

- **5-Layer Organization:** Actual file transfers are disabled.
- **Delete:** Actual filesystem deletion is disabled.
- **Time Machine:** Global snapshots and system-wide restore are not yet implemented.

These restrictions are intentional while core functionality, data integrity, and operation safety are being validated.

The product vision is broader than the current implementation. More capabilities will be enabled as development progresses.
