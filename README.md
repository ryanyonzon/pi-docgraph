# pi-docgraph

> **Purpose:** Primary documentation entry point for human developers. Introduces the project, explains how to install and use it, and links to detailed documentation.
>
> **Audience:** Human
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-08-03

AI-native documentation graph extension for the [Pi coding agent](https://pi.dev/). Treats documentation as a navigable graph — optimized for selective retrieval, ticket-driven workflows, and the principle that **code is always the source of truth**.

## Features

- **Selective retrieval** — AI agents read only the documents relevant to the current task, not the entire docs folder.
- **Ticket-driven workflows** — Kanban-style ticket board under `docs/tickets/` with status tracking, priorities, and acceptance criteria.
- **Code-as-source-of-truth** — Documentation describes the implementation; when they disagree, the code wins.
- **Cross-reference validation** — `docgraph_sync` detects broken links between documents.
- **Metadata-driven navigation** — Every document has a metadata block so agents can determine relevance before reading the body.
- **Context injection** — Automatically informs AI agents about the documentation system via `before_agent_start`.

## Installation

### Prerequisites

- [Node.js](https://nodejs.org/) ≥ 22
- [Pi coding agent](https://pi.dev/) installed

### As a Pi Extension

```bash
pi install npm:@ryanyonzon/pi-docgraph
```

After installation, restart your Pi session. The extension will detect whether the documentation graph has been initialized and inform the AI agent accordingly.

## Quick Start

### 1. Initialize the documentation graph

From within a Pi session, ask the AI agent:

```
Run docgraph_init to scaffold the documentation structure.
```

This creates:

| File | Purpose |
|------|---------|
| `README.md` | Human entry point |
| `AGENTS.md` | AI agent entry point & documentation router |
| `docs/SPEC.md` | What the system does and why |
| `docs/ARCHITECTURE.md` | How the system is built |
| `docs/API.md` | Communication contracts |
| `docs/DESIGN.md` | Design system conventions |
| `docs/ROADMAP.md` | Long-term vision and direction |
| `docs/BACKLOG.md` | Current work queue |
| `docs/tickets/` | Individual implementation tickets |

### 2. Read documentation selectively

```
docgraph_read docs/ARCHITECTURE.md
```

Returns the metadata block and body so the agent can determine relevance at a glance.

### 3. Create a ticket

```
docgraph_ticket_create "Add dark mode support" P2
```

### 4. Sync after code changes

```
docgraph_sync docs/API.md
```

Validates cross-references and updates the `Last Updated` timestamp.

## User Commands

These are slash commands available inside Pi:

| Command | Description |
|---------|-------------|
| `/docgraph:init` | Check if the documentation graph is initialized |
| `/docgraph:sync` | Prompt the agent to validate and update docs |
| `/docgraph:tickets` | Display the Kanban ticket board |
| `/docgraph:graph` | Display the documentation graph structure |

## AI Tools

The extension registers these tools for the AI agent:

| Tool | Description |
|------|-------------|
| `docgraph_init` | Scaffold the documentation structure |
| `docgraph_read` | Read a document's metadata and body |
| `docgraph_sync` | Validate cross-references and update timestamps |
| `docgraph_update` | Modify a document field |
| `docgraph_ticket_create` | Create a new implementation ticket |
| `docgraph_ticket_update` | Update ticket status, priority, or content |
| `docgraph_ticket_list` | List tickets, optionally filtered by status |

## Documentation Philosophy

This extension implements the conventions described in [docs/PHILOSOPHY.md](docs/PHILOSOPHY.md). The core principles are:

1. **Code is the source of truth** — never modify code to match docs.
2. **Selective retrieval** — agents should rarely need more than 1–2 documents per task.
3. **Graph, not monolith** — every document has one clear responsibility.
4. **Metadata-first** — the metadata block tells you whether to keep reading.

## Project Structure

```
pi-docgraph/
├── src/
│   ├── index.ts          # Extension entry point
│   ├── types.ts          # Type definitions
│   ├── utils.ts          # File I/O, metadata parsing, ticket persistence
│   ├── tools/
│   │   ├── doc-init.ts   # docgraph_init implementation
│   │   ├── doc-read.ts   # docgraph_read implementation
│   │   ├── doc-sync.ts   # docgraph_sync implementation
│   │   ├── doc-update.ts # docgraph_update implementation
│   │   ├── ticket-create.ts
│   │   ├── ticket-update.ts
│   │   └── ticket-list.ts
│   ├── commands/
│   │   └── index.ts      # Slash command handlers
│   └── events/
│       └── index.ts      # Event handlers (context injection)
├── test/
│   ├── utils.test.ts     # Link-path, metadata, backlog, ticket, validation tests
│   └── scaffold.test.ts  # Cross-reference checks across all scaffolding templates
├── package.json
├── tsconfig.json
├── tsconfig.test.json
└── LICENSE
```

## Related Documentation

- [docs/PHILOSOPHY.md](docs/PHILOSOPHY.md) — Full documentation conventions

## License

MIT © Ryan Yonzon
