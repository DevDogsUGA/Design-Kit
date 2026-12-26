# Architecture

Design-Kit is one npm package with a CLI and four main importable entries (`/eslint`, `/vitest`, `/storybook`, `/prototype`), plus browser-safe Next.js Storybook stubs (`/storybook/next-link`, `/storybook/next-navigation`). `tsdown` builds ESM entry files and shared chunks in `dist/`.

| Path             | Contents                                                                                                                                                                                                                                                                  |
| :--------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/core/`      | Config file, project paths, theme CSS `@import` resolution, upstream versions, command types, file transactions, crash recovery, JSON edits that keep comments, story transforms, story test detection, import scans, and update notifications. Commands share this code. |
| `src/cli/`       | One file per command. `index.ts` parses flags, prints results, and sets the exit code.                                                                                                                                                                                    |
| `src/theme/`     | CSS parser and contrast math                                                                                                                                                                                                                                              |
| `src/eslint/`    | `/eslint` entry                                                                                                                                                                                                                                                           |
| `src/vitest/`    | `/vitest` entry                                                                                                                                                                                                                                                           |
| `src/storybook/` | `/storybook` entry                                                                                                                                                                                                                                                        |
| `src/review/`    | Server, Storybook process, and review of `design-kit review`. `ui/` is its page, a React app that `tsdown` bundles into `dist/review/`                                                                                                                                    |
| `src/prototype/` | `/prototype` entry, which is safe to load in a browser                                                                                                                                                                                                                    |
| `templates/`     | Files that `init` copies into a project                                                                                                                                                                                                                                   |
| `skills/`        | Agent skills that `design-kit skill [name]` prints: `design-system/` and `design-prototype/`. `init` installs shims for both unless `--no-skills` is passed.                                                                                                              |
| `fixtures/`      | Two standalone apps, each with its own lockfile and package manager                                                                                                                                                                                                       |
| `scripts/`       | `fixture.mjs`, which tests the packed tarball in a copy of a fixture, and three browser checks of `design-kit review`                                                                                                                                                     |

## Rules

1. **Storybook loads `/storybook` in Node, in the manager page, and in the preview page.** An app loads `/prototype` in the browser. `src/storybook`, `src/prototype`, and `src/theme` must not import a `node:` module, or import anything but types from `src/core/config.ts` and `src/core/paths.ts`. ESLint checks this, and the browser build fails on a `node:` import. `src/core/version.ts` is safe to import. It holds the package manager detection and takes `fs` and `path` as an argument. `src/core/paths.ts` passes its own imports, and the update notice passes the modules from `process.getBuiltinModule`. `tests/unit/package-manager.test.ts` checks that both name the same command.
2. **`src/theme` takes CSS text.** `src/core/theme-files.ts` reads theme files and expands unconditional `@import` chains for `/vitest` and `src/cli/`. Both `/vitest` and `/storybook` share `src/theme/contrast.ts` (`measureContrast` and `measurePair`), so they report the same ratios and resolved colors. `src/core/stories.ts` and `src/cli/` share `src/vitest/story-meta.ts` to inspect story status tags.
3. **`src/core/upstream.ts` is the only source file that names upstream versions used at run time.**
4. **`schema.json` and `validateDesignKitConfig` state the same rules.** `tests/unit/config.test.ts` runs one set of cases through both.
5. **Commands return a `CommandResult`.** They do not print it or exit. With `--json`, stdout holds only that object and logs go to stderr. `review` runs until a stop signal, and prints its link to stderr.
6. **`init` receives `runAdd` as an argument of type `RunAddFn`.** It does not import `add.ts`.
7. **Every peer dependency is optional.** Otherwise `npx @devdogsuga/design-kit init` would install Storybook into the npx cache.
8. **No `postinstall` script.** No command commits, pushes, or edits `CODEOWNERS`.
9. **The review studio and its previews have different origins, so they talk only in messages.** `src/review/channel.ts` reads them in the studio, and `src/storybook/review-frame.ts` answers in the preview. The Vite plugin in `src/storybook/review-plugin.ts` adds that script only when `design-kit review` starts Storybook, and the script answers only the studio's origin. The plugin also serves prop types from Storybook's internal `core/docgen` service, which a Storybook release may change. It keeps Storybook from watching the files that the studio writes. When a hot update stops a story, the preview reports `aborted` and the studio renders the story again. The page sends a mark only for a preview that has rendered the current source at the current size. `src/review/ui/previews.ts` decides that.
10. **The studio's address is the only record of what is on screen.** `src/review/address.ts` reads and writes it. It also holds the review step and the designs. Opening an item, a step, or the next group of variations adds a history entry. Changing how an item is shown replaces the entry.
11. **`src/review/book.ts` is the only writer of a review.** The studio and agents send it one action at a time. `contract.ts` lists the actions, and `refuseActor` in `actions.ts` is the only permission check. `rules.ts` and `actions.ts` read no files. An action about an item, a decision or an approval says which one was on screen, and the server refuses it when that has changed since.
12. **Approve runs `promote`'s code, and writes the approval file in the same transaction.** A failed step restores every file. Approve also writes a new item id to `design-review.json`. A promotion updates the approvals of other items whose files it moves or rewrites. The next `review`, `promote` or `add`, and every open studio, restores the files of a killed command from `.design-kit/recovery`. A file that someone else edited stays as it is. `promote`, `add` and Approve hold `.design-kit/files-lock` while they change files. A write moves the old file aside, compares it, and links the new file to the path, so it never replaces an edit.
13. **`design-review.schema.json` and `validateDesignFile` state the same rules.** `tests/unit/design-file.test.ts` runs one set of cases through both.

## Fixtures

| Fixture             | Package manager                             | Differences that matter                                                        |
| :------------------ | :------------------------------------------ | :----------------------------------------------------------------------------- |
| `vite-tanstack`     | Yarn 4.18.0, `node-modules`, 1 day age gate | Vitest 5, TypeScript 5.9, `text-section` and `spacing-section`                 |
| `vinext-cloudflare` | pnpm                                        | Vitest 4.1, TypeScript 6.0, PostCSS, `src/ui`, `src/app`, Storybook smoke test |

Both pin exact versions that were at least one day old when they were added. Yarn refuses newer ones.

## Contracts

A change to a flag, exit code, diagnostic ID, JSON field, config key, or exported type is a change to the public API. Removing or renaming one is a breaking change.
