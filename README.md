# @knot-ai/cli

Local Context Seeder, Environment Bridge & Turn-0 Invariant Synchronizer for **Knot** — the Shared Brain for all your AIs.

The Knot CLI connects your local developer environment (Cursor, Windsurf, Claude Code, Antigravity) to your user's shared brain in Knot. It eliminates cold starts and manual prompt copy-pasting by synchronizing ratified project decisions, tech stack invariants, and lifecycle handoffs directly into your editor's prompt window.

---

## Installation

Install globally via npm:
```bash
npm install -g @knot-ai/cli
```

Or run directly with `npx`:
```bash
npx @knot-ai/cli --help
```

Or install directly from GitHub (releases / repository):
```bash
# Direct from GitHub repository
npm install -g github:ConnectKnot/knot-cli
```

---

## ⚡ One-Shot AI Prompt (Cursor, Windsurf, Claude Code)

Paste this prompt into your AI coding tool to configure your project for Knot Turn-0 continuity:

```markdown
Configure this repository to use Knot for Turn-0 context continuity:

1. Install the CLI:
   Run `npm install -g @knot-ai/cli`

2. Initialize Knot:
   Run `knot init` to configure `.cursor/mcp.json` and install git post-commit lifecycle hooks.

3. Verify Environment:
   Run `knot doctor` to ensure `.gitignore` guards are active and MCP endpoints are healthy.

4. Turn-0 Invariant Injection:
   Run `knot sync` to pull active project decisions into `.cursorrules` / `.windsurfrules`.
```

---

## Quickstart

### 1. Log in with Knot
Authenticate with your Knot account via browser OAuth 2.0 PKCE. Credentials are saved in `~/.knot/credentials.json`, readable only by your user account:
```bash
knot login
```

### 2. Initialize in Your Project
Run `knot init` in your project root to automatically configure your editor's MCP settings (`.cursor/mcp.json`), protect secrets in `.gitignore`, and install non-blocking git lifecycle hooks:
```bash
knot init
```

### 3. Verify Health
Run `knot doctor` to ensure your local environment, git hooks, and MCP connections are correctly wired:
```bash
knot doctor
```

---

## Commands

### `knot login`
Authenticates via browser-based OAuth 2.0 PKCE with Knot and saves credentials locally.
```bash
knot login [--domain <domain>] [--port <port>] [--no-browser] [--developer]
```
Add `--developer` to use `knot app`.

The sign-in link is always printed. Add `--no-browser` to open it yourself.

### `knot whoami`
Displays your current Knot authentication status and checks connectivity to the Knot MCP gateway.
```bash
knot whoami
```

### `knot init`
Initializes Knot in the current directory:
- Discovers and configures editor MCP settings (`.cursor/mcp.json`).
- Automatically adds sensitive files and credentials to `.gitignore`.
- Installs local git post-commit and agent-stop lifecycle hooks.
- Scans initial project context.
```bash
knot init [--endpoint <url>] [--token <token>]
```

### `knot seed`
Scans local repository facts, architecture rules, and configs. Extracts scrubbed context atoms with zero high-entropy secret leakage:
```bash
# Dry run to inspect extracted atoms locally
knot seed --dry-run

# Push scrubbed context atoms to Knot cloud
knot seed --push
```
Seeding again updates the records for `package.json`, `pyproject.toml`, `README.md` and the git branch. The command exits with code 1 if anything was not saved.

### `knot sync`
Syncs active Knot project invariants directly into `.cursorrules` or `.windsurfrules`. Preserves user-defined custom rules and idempotently updates Knot-managed blocks:
```bash
knot sync [--rules-file .cursorrules] [--branch main]
```
Edits you make inside the Knot block are saved to Knot. If Knot can't be reached or refuses, the file stays as it was and the command exits with code 1.

### `knot watch`
Starts a lightweight local background daemon to poll for incoming agent handoffs and project invariant updates:
```bash
knot watch [--rules-file .cursorrules] [--poll-interval 15000]
```

### `knot doctor`
Performs an automated environment audit verifying:
- Node.js runtime compatibility.
- Git repository detection.
- Knot authentication status.
- Editor MCP configuration.
- `.gitignore` credential protection.
- Deterministic lifecycle hook installation.
```bash
knot doctor
```

### `knot hook`
Deterministic zero-prompt lifecycle hooks invoked by git or agent events:
```bash
# Git post-commit: extracts architectural decisions from commit messages
knot hook post-commit

# Agent stop: captures completed turns and ratified invariants
knot hook agent-stop
```

### `knot app`
Creates and manages developer apps and API keys. Requires `knot login --developer`.
```bash
knot app create --name "My App" --write-env
knot app list
knot app rotate --product-id <id> --write-env
```

### `knot drop`
Creates a limited-use upload link for adding files to Knot.
```bash
knot drop [--project <name>] [--max-uploads <count>] [--ttl <seconds>]
```

### `knot ingest`
Adds files or URLs to Knot.
```bash
knot ingest <targets...> [--project <name>] [--drop <url>]
```

### `knot room`
Creates and runs Knot Rooms. Every command prints JSON.
```bash
knot room create --title "Fix login" --goal "Ship the login fix" --participant claude:builder --participant cursor:verifier
knot room invite <roomId> --email teammate@example.com
knot room read <roomId>
knot room post <roomId> --intent CLAIM --summary "Taking the login bug"
knot room wait <roomId>
knot room attach <roomId> demo.mov
knot room upload <roomId> shot1.png shot2.png demo.mp4
knot room files <roomId>
knot room delete-file <fileId>
knot room download <fileId>
knot room control <roomId> pause --owner-confirmed
```
Run `knot room <command> --help` for every option.

### Records
```bash
knot save "Use Postgres" --kind decision --project Knot --key database
knot save "Use Postgres 17" --kind decision --project Knot --key database --replaces <id>
knot find "database" --project Knot
knot list --limit 50
knot history <id>
knot changes --since 2d
knot delete <id> --yes
```
`knot save` exits with code 1 when Knot asks how records relate. Nothing is saved until you say, with `--replaces`, `--coexists` or `--new-subject`. `knot delete` is permanent.

### Handoffs
```bash
knot handoff create claude "Review the login fix"
knot handoff pending
knot handoff update <id> completed --summary "Merged"
```

### Sharing
```bash
knot share "Website" --email teammate@example.com
knot scope list
knot scope use "Website"
knot members
knot updates
```

### `knot tool`
Lists every Knot tool, or calls one with JSON.
```bash
knot tool
knot tool get_context_recovery '{"query":"pricing"}'
```

### `knot logout`
Clears stored credentials from `~/.knot/credentials.json`:
```bash
knot logout
```

---

## Architecture & Privacy Guarantees

1. **Zero Secret Leakage**: The integrated secret scrubber strips high-entropy keys (`sk_live_*`, AWS access keys, GitHub tokens, JWTs, passwords) before any atom leaves your machine.
2. **Credential Isolation**: Local MCP tokens are saved only to `~/.knot/credentials.json` or `.gitignore`-protected local files.
3. **Turn-0 Injection**: Invariants are injected directly into editor rule files so AI models adhere to project constraints from prompt 0 without manual invocation.

---

## License

MIT © [Knot Technologies Inc.](https://connectknot.com)
