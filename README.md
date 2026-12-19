# Design-Kit

Design-Kit is a component workflow for sites that use shadcn/ui, Tailwind CSS v4, and Storybook 11. Base components start as drafts. A person reviews them in Storybook, and a command moves the approved ones into the folder that pages may import.

The npm package is `@devdogsuga/design-kit`. Version 0.1.0 is not published yet. This repository has the config format, the types, and the test fixtures. The commands and the three entries below are stubs that throw an error.

## What the package contains

| Part                               | Purpose                                                                |
| :--------------------------------- | :--------------------------------------------------------------------- |
| `design-kit` command               | `init`, `add`, `promote`, `update`, `doctor`, and `skill`              |
| `@devdogsuga/design-kit/eslint`    | A flat config preset that rejects an import of a draft outside a story |
| `@devdogsuga/design-kit/vitest`    | Assertions for color contrast and story coverage                       |
| `@devdogsuga/design-kit/storybook` | Storybook config factories, status badges, and blocks for token pages  |
| `schema.json`                      | JSON Schema for `design-kit.json`, the config file in each app         |

The package has no root entry, so `import "@devdogsuga/design-kit"` fails.

It supports Vite 8 apps and [vinext](https://vinext.dev) apps on React 19. It needs Node 22.20, 24, or 26 and later.

## Development

You need Node, pnpm, and git. No account or token is required.

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm build
```

`pnpm fixture <name> <script>` tests the packed tarball in a real app. It copies `fixtures/<name>` to a temporary folder, installs the tarball with that app's package manager, and runs one of its scripts:

```sh
pnpm fixture vite-tanstack build
pnpm fixture vinext-cloudflare test
```

If a step fails, the command prints the folder and leaves it in place. Run one fixture at a time, because each run rebuilds `dist`.

[ARCHITECTURE.md](ARCHITECTURE.md) describes the source folders and the rules between them.

## Releases

A push to `main` with a version that npm does not have starts `.github/workflows/release.yml`. It packs the tarball, records its hashes, and waits for approval of the `publishing` environment. The publish job stays off until the repository variable `DESIGN_KIT_PUBLISHES` is `true`.

Before the first release, an npm owner publishes `0.0.0` by hand with `npm publish --provenance=false`, then adds a Trusted Publisher for this repository, `release.yml`, and the `publishing` environment allowing direct `npm publish`. Configure required reviewers on the GitHub `publishing` environment before setting `DESIGN_KIT_PUBLISHES` to `true`.

## License

BSD-3-Clause. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists code from other projects.
