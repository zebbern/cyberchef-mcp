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
- Ciphers read their input as exact bytes. Text such as `é` or `€` is encrypted as UTF-8, as OpenSSL does it, where the web app uses other bytes for some characters. Binary input, such as the result of From Base64, no longer needs `Input` set to `Raw`.
- Regular expression, Diff, and tables keep in text what the web app shows with colour and layout: `[[match]]`, `[-removed-]`, `{+added+}`, and tabs between cells.

### Added

- CyberChef 11.7.0, up from 11.5.0. It adds Parse X.509 certificate bundles.
- `bake` takes the name of a saved recipe, steps given as names only, and recipes from the web app with disabled steps.
- `save_recipe` checks operation names and arguments.
- Cancelling a call stops the running operation. Folder runs and `specialist` report progress.
- `specialist` finds one-byte XOR and ROT13 keys without a crib, for English text, and decodes raw deflate inside Base64.
- `magic` and `specialist` go on to the innermost data, such as the JSON in a gzip file in Base64, and decode UTF-16, which PowerShell's `-EncodedCommand` uses.
- `specialist` looks for XOR and ROT13 keys under hex and Base64 too, and finds a crib that comes late in the data.
- Unzip, Untar, Extract Files, and Split Colour Channels return their files, and `outputPath` saves them to a folder. They used to return one NUL byte.
- An error in a recipe names the step that failed and what it was given.
- Paths, including `CYBERCHEF_RECIPE_PATH`, may start with `~`.
- The repository can be added to Claude Code and Codex as a plugin marketplace.

### Fixed

- The install script did not find npm on Linux and macOS unless npm itself ran it. If it did not run at all, the server now says how to run it.
- Accented text such as `café` came back as Base64 from many operations.
- Operations whose defaults differed from the web app, such as Split, To Table, CSS Beautify, and JSON to CSV, now match it.
- Mounted `cc_` tools passed option labels in place of option values.
- Bytes from ciphers and stream ciphers could be damaged between steps, or shown as the wrong text.
- Raw Inflate, and `magic` on compressed or encrypted data, could hang until the timeout.
- PEM to JWK ran the opposite operation. JWK to PEM, Public Key from Private Key, Public Key from Certificate, Text-Integer Conversion, Pseudo-Random Prime Generator, and XPRESS LZ77+Huffman Decompress could not be found.
- Argon2, Argon2 compare, LM Hash, Generate all hashes, and Fuzzy Match failed to run.
- Magic, Register, Subsection, and Return were listed as available, but cannot run here.
- A key with a misspelt field ran with an empty key.
- A folder result could be several times over the output limit.
- On Windows, an output folder inside the input folder was read as input when its letter case differed.
- One failing file stopped a whole folder.
- A byte order mark was lost when a result was saved.
- Output from a CyberChef dependency could break the protocol stream.
- The server kept running after its client disconnected.
- The Codex plugin pointed to a `skills/` folder that does not exist.

## 1.0.0

First release.
