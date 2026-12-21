# Install

Node.js 24, 25, or 26.

**Claude Code:**

```bash
claude mcp add cyberchef -- npx -y @zebbern/cyberchef
```

**Codex CLI:**

```bash
codex mcp add cyberchef -- npx -y @zebbern/cyberchef
```

**Any MCP client** (Claude Desktop, Cursor, Kimi, and others). Paste this next to the servers already in the file:

```json
"cyberchef": {
  "command": "npx",
  "args": ["-y", "@zebbern/cyberchef"]
}
```

This entry sets every server variable. `CYBERCHEF_ALLOW_NETWORK` set to `false` refuses the two operations that use the network. The other values are the defaults.

```json
"cyberchef": {
  "command": "npx",
  "args": ["-y", "@zebbern/cyberchef"],
  "env": {
    "CYBERCHEF_ALLOW_NETWORK": "false",
    "CYBERCHEF_MAX_OUTPUT_CHARS": "20000",
    "CYBERCHEF_TIMEOUT_MS": "30000",
    "CYBERCHEF_MAGIC_TIMEOUT_MS": "60000",
    "CYBERCHEF_SPECIALIST_TIMEOUT_MS": "180000",
    "CYBERCHEF_FOLDER_TIMEOUT_MS": "600000",
    "CYBERCHEF_RECIPE_PATH": "~/.cyberchef/recipes.json"
  }
}
```

## Plugin

As a plugin, the same server installs from this repository.

**Claude Code plugin:**

```bash
claude plugin marketplace add zebbern/cyberchef-mcp
claude plugin install cyberchef@cyberchef-mcp
```

**Codex plugin:**

```bash
codex plugin marketplace add zebbern/cyberchef-mcp
codex plugin add cyberchef@cyberchef-mcp
```
