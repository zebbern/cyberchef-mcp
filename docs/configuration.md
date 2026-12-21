# Configuration

Set these on the `env` object of the `cyberchef` entry in [Install](install.md). Unset means the default.

| Variable | Default | Effect |
| --- | --- | --- |
| `CYBERCHEF_ALLOW_NETWORK` | allowed | `false`, `0`, `no`, or `off` refuses `HTTP request` and `DNS over HTTPS`, the two operations that use the network. |
| `CYBERCHEF_MAX_OUTPUT_CHARS` | `20000` | The most output text one result carries. `outputPath` always gets all of it. |
| `CYBERCHEF_TIMEOUT_MS` | `30000` | Time limit for one `bake` or `run_operation`. |
| `CYBERCHEF_MAGIC_TIMEOUT_MS` | `60000` | Time limit for one Magic run. |
| `CYBERCHEF_SPECIALIST_TIMEOUT_MS` | `180000` | Time limit for one `specialist` ladder. Past it the result keeps what was found. |
| `CYBERCHEF_FOLDER_TIMEOUT_MS` | `600000` | Time limit for a whole folder. Past it the result keeps what ran. |
| `CYBERCHEF_RECIPE_PATH` | `~/.cyberchef/recipes.json` | File used by the recipe tools. It may start with `~`. |
