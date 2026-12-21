# Development

```bash
npm install
npm run typecheck
npm test
npm start
```

`npm install` downloads CyberChef without running its Grunt postinstall, then applies the Node API patches. Do not install this package with `--ignore-scripts`.

`npm start` runs this checkout through `src/index.ts`. `npm test` is `node:test`. `npm run typecheck` checks `src/` and `test/`. `npm run docs` rewrites [tools.json](tools.json) and [operations.json](operations.json).

To point a client at this folder before publish, use `node` as the command and `src/index.ts` in this folder as the argument. The published command is in [Install](install.md).

## CyberChef updates

`scripts/cyberchef.json` names the CyberChef release this package installs, with its checksum. It is an exact version, because the patches and the Magic changes depend on CyberChef's code, and a new release has to pass the tests first.

Every Monday, `.github/workflows/cyberchef-update.yml` looks for a new release. If there is one, it runs the tests with it, pushes a `cyberchef-<version>` branch, and opens an issue with the result and a link for the pull request. After the merge, publish a new version of this package. Until then, users stay on the release they have.

To do the same by hand:

```bash
npm run update-cyberchef
npm test
```

## Publish

`npm run build` writes `dist/`. `npm publish` runs that build first. The published command is `dist/index.js`.
