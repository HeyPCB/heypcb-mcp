# Contributing to @heypcb/mcp

This repository is the package's source: what is on its `main` is what
npm has. Every push to `main` is a release: this repository's CI publishes
it to npm with provenance (the next patch version, unless `package.json`
names a newer one), tags the commit and makes its GitHub release.

HeyPCB's own repository keeps a copy of this package and merges this
repository's `main` into it, so work merged here is never lost there. Work
done there first may arrive here as one release commit, "Release <version>
(monorepo <sha>)", made only on top of everything already on `main` here:
it adds to this repository's history and never replaces it.

- **Issues**: open them here — bugs, questions, agents or platforms that do
  not work, ideas.
- **Pull requests** are welcome. CI runs the tests on every pull request,
  and an accepted one is merged here; merging it is a release.
- **Security problems**: please do not open a public issue; see
  [SECURITY.md](SECURITY.md).

## Working on it

Node.js 18 or newer and pnpm 9 (`corepack enable` gives you the version
`package.json` names).

```sh
pnpm install --ignore-workspace --frozen-lockfile
pnpm run typecheck
pnpm run test          # node --test against a fake HeyPCB host
pnpm run build         # dist/cli.js, one bundled file
pnpm run test:smoke    # the built file over stdio
```

The package holds no design logic: it passes HeyPCB's remote MCP tools
through unchanged and adds the tools that need your files
(`open_kicad_project`, `upload_project`, `save_export` and the rest). A
board from Altium, Eagle or EasyEDA goes up as it is: HeyPCB's server
converts it, never this package. A change to what a remote tool
does belongs to HeyPCB's server, not here — an issue is the way to ask
for one.

By contributing you agree that your contribution is licensed under this
repository's MIT licence.
