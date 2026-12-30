# gridtv

Read `CLAUDE.md` first: it covers the product behavior, the changes made to upstream Streamwall and the release process.

## Code Review Rules

### The video wall

- Treat a weaker Electron setting (context isolation, sandbox, navigation or permission checks) as P1, because the app loads remote pages.

### Dependency updates

- For a major update, or a minor one below 1.0, read the release notes of every version in between and check each place `packages/` uses the package.
- For an update to a GitHub Action, compare the inputs and outputs the files in `.github/` use with the new version, and check whether it needs another runner, Node version or token permission. Actions stay pinned to a full commit hash with the version in a comment.
- `allowScripts` in the root `package.json` approves npm install scripts at exact versions. If an approved version changes, say so and check what its install script does.
- Packages that belong together must have the same version, such as `vitest` with `@vitest/coverage-v8`, and the `@electron-forge` packages.
- Tell a vulnerability in something the app ships from one in a build tool.
