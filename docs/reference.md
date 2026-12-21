# Reference

Argument schemas for the 15 always-on tools are in [tools.json](tools.json). Every CyberChef operation, with its argument names, types, defaults, and accepted values, is in [operations.json](operations.json).

CyberChef 11.7.0, stdio. These tools stay registered for the whole session.

| Tool | Role |
| --- | --- |
| `search_operations` | Operations that do what the query says, best match first. Without a query, every operation name by category. |
| `describe_operation` | What an operation does and its arguments. |
| `run_operation` | One operation by name. |
| `bake` | Several operations in order, or a saved recipe by name. |
| `magic` | Detects how data is encoded and decodes it. See below. |
| `specialist` | Decodes data that `magic` could not. See below. |
| `list_categories` | Category names and operation counts. |
| `save_recipe` / `load_recipe` | Store a named recipe, or return its steps. |
| `list_recipes` / `delete_recipe` | List saved names and step counts, or remove one. |
| `enable_operations` / `disable_operations` | Add or remove named operations as tools of their own. |
| `enable_category` / `disable_category` | The same for a whole category. |

Mounted tools are named `cc_` plus a slug of the operation name. Disabling removes only those tools. An operation mounted both by name and by category stays until both are disabled.

An unknown tool field, operation, argument, or value is an error that lists what is accepted.

## Search

`query` is what the operation should do, or part of its name: `base64 decode`, `hex to text`, `sha256`, `decrypt aes`. The result is `total` and `operations`. Each hit has `name`, `category`, a one-line `description`, and the names of its `args`. `limit` is 10 by default and 50 at most. `category` limits the search to one category.

An operation that cannot run has `available: false` and `unavailableReason`.

## Arguments

`args` is an object of argument names and values, or a list in CyberChef's order. An argument that is left out keeps its CyberChef default. Names ignore case, spaces, and punctuation, so `removeNonAlphabetChars` is `Remove non-alphabet chars`.

- `choice` and `preset` take one of the listed values, or `{ "option": "Raw" }`. A `preset` fills in the arguments in `sets`, unless those are given too.
- `string` may list `suggestions`. A suggestion's label works, and so does any other value.
- `encoded string`, such as a key, is `{ "option": "UTF8", "string": "my secret" }`. `option` says how `string` is written. A plain string uses the default option. Text that does not fit its option, such as `my secret` as `Hex`, is an error, and so is any other field.
- `usedWhen` means the argument only counts when another one has that value.
- When two arguments share a name, the second is `Name_2`. Plain `Name` goes to the one in use.

## Input and output

`run_operation`, `bake`, `magic`, `specialist`, and mounted tools take one of these:

- `input` plus `inputEncoding`: `utf8` (default), `base64`, or `hex`. Input that is not valid Base64 or hex is an error.
- `inputPath`: a file, or a folder of up to 200 files, nested files included. File bytes are used as they are, so `inputEncoding` is ignored.

A path may start with `~`.

Ciphers and parsers with an `Input` argument read `Hex` by default. They get the exact bytes either way: set `Input` to `Raw` for text, and leave it for hex or for binary data, such as a file or the result of From Base64.

The result is JSON with `output`, `encoding`, and `type`. Text has `encoding: "utf8"`. Binary has `encoding: "base64"`. Output past `CYBERCHEF_MAX_OUTPUT_CHARS` is cut, with `truncated: true` and a `note` that gives the full length.

`outputPath` writes all of the raw bytes. The result then has `outputPath`, `byteLength`, and a short `preview` (`previewHex` for binary) in place of `output`. An existing file is refused unless `overwrite` is `true`.

Unzip, Untar, Extract Files, and Split Colour Channels unpack files. One file comes back as `output`, with its name in `fileName`. Several come back as `files`, each with `name`, `output`, and `encoding`, and `outputPath` is then the folder to save them in. A name that would leave that folder is changed, and `savedAs` gives the new one. A recipe step works on one file, so a step after several is an error.

Some CyberChef results are web pages, and come back as text. Diff marks changes as `[-removed-]` and `{+added+}`. Regular expression marks matches as `[[match]]`, unless `Output format` lists them. Table cells are separated by tabs. To Table with `Format` set to `HTML`, and Render Markdown, return HTML.

For a folder, `outputPath` is a folder too, and each result keeps its relative name. The result lists `files`. A file that fails is in `failures` with its `error`, and the other files still run. `files` share the output limit. When they do not fit, `unlistedFiles` counts the ones that were saved but not listed. Without `outputPath`, the run stops there, with `truncated: true` and `remainingFiles`. A folder also stops at `CYBERCHEF_FOLDER_TIMEOUT_MS` and keeps what ran. An output folder inside the input folder is not read as input.

Cancelling a call stops the operation that is running. A client that asks for progress gets one update per file, or per attempt in `specialist`.

## Recipes

A recipe is a list of steps: `[{ "op": "From Base64" }, { "op": "Gunzip" }]`. A step without arguments may be only its name. JSON recipes saved by the CyberChef web app work, and their `disabled` steps are skipped.

If a step fails, the error names the step and shows what the step before gave it.

`save_recipe` checks operation names and arguments, then stores the steps in `~/.cyberchef/recipes.json`. A different path is in [Configuration](configuration.md). Saving a name again replaces it. Names ignore case and cannot contain path separators. `bake` takes a saved name as `recipe`.

## Magic

`magic` returns:

- `decoded`: whether a decoding made sense.
- `recipe`, `output`, `encoding`, `type`: the best decoding, in full. The recipe works in `bake`.
- `fileName` or `files`: what an archive held.
- `fileType`, `language`: what the output looks like, when known.
- `candidates`: other decodings, with a preview of each.
- `inputFileType`: the type of the input, when it is a known file.
- `note`: what to try next, when nothing was decoded.

`crib` is part of the plaintext, as text or a regular expression. Case is ignored. With a crib, only decodings that contain it count, and `matchedCrib` says whether one did.

`depth` is how many decode steps Magic may chain, `3` by default. `intensive` also tries one-byte XOR keys, bit rotations, and character encodings, and is much slower. `languageSupport` checks for every language.

With `outputPath`, nothing is written unless something was decoded.

## Specialist

`specialist` returns the same fields as `magic`. It makes up to 12 attempts:

1. Magic.
2. One decoder, then Magic: From Base64, From Base32, From Base58, From Hex, URL Decode, From Quoted Printable, Gunzip, Zlib Inflate, and Raw Inflate. A decoder that cannot apply to the data is skipped.
3. XOR Brute Force and ROT13 Brute Force, which try every one-byte key and every amount. Hex and Base64 input also gets this after it is decoded.

A crib match stops the ladder. A text crib is searched for in the first megabyte, and a regular expression in less. Without a crib, results that make sense come first. An XOR or ROT13 key is a guess from English letter frequency, and `note` says so. Text under 12 characters is too short to guess a key for. Pass a crib when you can.

`prefix` is a recipe for steps you already know. It runs before every attempt and is part of the `recipe` in the result. `maxAttempts` stops earlier. `failures` lists attempts that threw or timed out.

The ladder stops at `CYBERCHEF_SPECIALIST_TIMEOUT_MS` and keeps what it found, with `truncated: true` and `remainingAttempts`.

## Limits

CyberChef cannot run these outside the web app:

- Flow control: Fork, Merge, Subsection, Register, Jump, Conditional Jump, Label, Return, and Comment. Call `bake` once per piece instead.
- Magic, which is the `magic` tool here.
- JavaScript Beautify, JavaScript Minify, JavaScript Parser, Syntax highlighter, and Optical Character Recognition.

`HTTP request` and `DNS over HTTPS` are the only operations that use the network. [Configuration](configuration.md) can turn them off.
