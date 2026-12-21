# <h1 align="center">CyberChef</h1>

> Local [stdio](https://modelcontextprotocol.io) MCP server for [CyberChef](https://gchq.github.io/CyberChef) 11.5.0. The client keeps a small tool list. Every operation stays callable through `run_operation` and `bake`. A category, or a named list of operations, can be mounted as `cc_` tools for the rest of the session.

```mermaid
flowchart TD
  client[MCP client]
  search[search_operations and describe_operation]
  run[run_operation bake and magic]
  mount[enable_category and enable_operations]
  mounted[cc_ tools]
  chef[CyberChef 11.5.0]
  files[inputPath and outputPath]
  recipes[saved recipes]
  client --> search
  client --> run
  client --> mount
  mount --> mounted
  search --> chef
  run --> chef
  mounted --> chef
  run --> files
  run --> recipes
```



> [!Note]
>
> **Requirements:** [Node.js 24, 25, or 26](https://nodejs.org/en/download)
>
> **Windows:** the official installer from [nodejs.org](https://nodejs.org/en/download) is the simplest route. If you manage Node with [nvm-windows](https://github.com/nvm-windows/nvm):
>
> ```
> nvm install 24 && nvm use 24
> ```
>
> **Linux:** follow the [NodeSource](https://github.com/nodesource/distributions) instructions for your distribution, or install the `nodejs` package from your package manager.

## Install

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

To install it as a Claude Code or Codex plugin, see [docs/install.md](docs/install.md).

## What it does

An agent gets exact encoding, decoding, encryption, hashing, compression, and parsing, without working the data out by hand. Fifteen tools stay registered. Their schemas are in [docs/tools.json](docs/tools.json). All 505 operations and their arguments are in [docs/operations.json](docs/operations.json).

| Tool | Role |
| --- | --- |
| `magic` | Detects how data is encoded, and returns the decoded data with the recipe that worked. |
| `specialist` | Decodes data that `magic` could not, including one-byte XOR and ROT13 with an unknown key. |
| `search_operations` | Finds operations by what they do, such as `hex to text`. |
| `describe_operation` | What an operation does, its arguments, and their accepted values. |
| `run_operation` | One operation by name. |
| `bake` | Several operations in order, or a saved recipe by name. |
| `list_categories` | Category names and operation counts. |
| `save_recipe` / `load_recipe` | Store a named recipe, or return its steps. |
| `list_recipes` / `delete_recipe` | List saved names, or remove one. |
| `enable_operations` / `disable_operations` | Add or remove named operations as `cc_` tools. |
| `enable_category` / `disable_category` | The same for a whole category. |

Give `magic` something unknown:

```json
{ "input": "NjggNjUgNmMgNmMgNmYgMjAgNzcgNmYgNzIgNmMgNjQ=" }
```

It returns the plaintext and a recipe that `bake` and `save_recipe` accept as it is:

```json
{
  "decoded": true,
  "recipe": [
    { "op": "From Base64", "args": ["A-Za-z0-9+/=", true, false] },
    { "op": "From Hex", "args": ["Space"] }
  ],
  "output": "hello world",
  "encoding": "utf8",
  "type": "byteArray",
  "language": "en",
  "candidates": [
    {
      "recipe": [{ "op": "From Base64", "args": ["A-Za-z0-9+/=", true, false] }],
      "preview": "68 65 6c 6c 6f 20 77 6f 72 6c 64"
    }
  ]
}
```

Data comes in as `input` (text, Base64, or hex) or as `inputPath`, a file or a folder of up to 200 files. `outputPath` writes the raw bytes and returns only the path, the size, and a short preview, so large and binary data stay out of the conversation. Existing files are kept unless `overwrite` is `true`.

A mistake in an operation, an argument, or a value returns an error that lists what is accepted. Details are in [docs/reference.md](docs/reference.md).

## Configuration

Time limits, the output limit, the network switch, and the recipe file are environment variables, listed in [docs/configuration.md](docs/configuration.md).

## Development

```bash
npm install
npm run typecheck
npm test
npm start
```

`npm install` downloads CyberChef 11.5.0 without running its Grunt postinstall, then applies the Node API patches. Do not install this package with `--ignore-scripts`.

To point a client at this folder before publish, use `node` as the command and `src/index.ts` in this folder as the argument. More detail is in [docs/development.md](docs/development.md).

## License

Apache-2.0. See [LICENSE](LICENSE). CyberChef is Crown copyright and is also Apache-2.0.
