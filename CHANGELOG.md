# Changelog

## 1.1.0

This release changes what the tools return, to suit the agents that read them.

### Changed

- `magic` returns the decoded data in `output`, with a `recipe` that `bake` accepts, and a short list of `candidates`. It used to return CyberChef's raw report.
- `specialist` returns the same fields as `magic`. `rank`, `reason`, and `hit` are gone. `failures` is a list of sentences.
- `search_operations` ranks operations by what they do, so `base64 decode`, `sha256`, and `decrypt aes` find them. It returns 10 hits unless `limit` says otherwise, and only names when there is no query. An operation in two categories is listed once.
- `describe_operation` returns plain text, and for each argument its default and accepted values.
- Output over 20,000 characters is cut unless `outputPath` is set. `CYBERCHEF_MAX_OUTPUT_CHARS` changes the limit.
- With `outputPath`, the result has the path, the size, and a preview in place of the output.
- An existing file at `outputPath` is refused unless `overwrite` is `true`.
- Unknown fields, arguments, and values are errors that list what is accepted. They used to be ignored.
- Input that is not valid Base64 or hex is an error.
- A key that does not fit its encoding, such as `my secret` as `Hex`, is an error. It used to give a wrong result.
- `CYBERCHEF_ALLOW_NETWORK` refuses only `HTTP request` and `DNS over HTTPS`, the two operations that use the network. `0`, `no`, and `off` work like `false`.
- A folder result lists `files` by relative name.

### Added

- `bake` takes the name of a saved recipe, steps given as names only, and recipes from the web app with disabled steps.
- `save_recipe` checks operation names and arguments.
- Cancelling a call stops the running operation. Folder runs and `specialist` report progress.
- `specialist` finds one-byte XOR and ROT13 keys without a crib, for English text, and decodes raw deflate inside Base64.
- An error in a recipe names the step that failed and what it was given.
- Paths, including `CYBERCHEF_RECIPE_PATH`, may start with `~`.

### Fixed

- Accented text such as `café` came back as Base64 from many operations.
- Operations whose defaults differed from the web app, such as Split, To Table, CSS Beautify, and JSON to CSV, now match it.
- Mounted `cc_` tools passed option labels in place of option values.
- Argon2 and Argon2 compare failed to load.
- One failing file stopped a whole folder.
- A byte order mark was lost when a result was saved.
- Output from a CyberChef dependency could break the protocol stream.
- The server kept running after its client disconnected.
- The Codex plugin pointed to a `skills/` folder that does not exist.

## 1.0.0

First release.
