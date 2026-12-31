# Design-Kit

Design-Kit is a component workflow for sites that use shadcn/ui, Tailwind CSS v4, and Storybook 11. Base components start as drafts. A person reviews them in the review studio, and an approval moves them into the folder that pages may import.

The package is published on npm as [`@devdogsuga/design-kit`](https://www.npmjs.com/package/@devdogsuga/design-kit).

## Get started

You need an app on React 19 with Vite 8 or [vinext](https://vinext.dev), and Node 22.20, 24, or 26 and later. The commands use npm. [Package managers](#package-managers) has the ones for pnpm, Yarn and Bun, with another one for the first install.

1. **Set up the app.** Run this in the app directory:

   ```sh
   npx @devdogsuga/design-kit init
   npx --no -- playwright install chromium
   ```

   `init` installs the packages, writes the config files, and adds starter components as drafts. The second command installs the browser for the story tests. Commit the result.

2. **Start the review studio.** It shows every story of the app, and runs until you press Ctrl+C:

   ```sh
   npm run review
   ```

   If `package.json` had another script `review` before, `init` kept it. Run `npx --no -- design-kit review` then.

3. **Approve a first component.** Open the Review tab and choose a draft. Go through its steps, approve each variation, run the checks, and click Approve. The studio moves the component from the draft folder to the `ui` folder. Approve needs your `user.name` in Git.

4. **Commit the approval file** with the files that moved. The window that Approve opens lists every file it changes:

   ```sh
   git add design-approvals src
   git commit -m "Approve the button"
   ```

5. **Connect a coding agent.** It reads the comments that you send, and changes the code. Add the server in [Work with agents](#work-with-agents) to the MCP config of the agent. Then write a comment in the studio and click Send feedback.

[Review studio](#review-studio) describes each step, and what opens an approved component again.

## What the package contains

| Part                               | Purpose                                                                                                     |
| :--------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| `design-kit` command               | `init`, `add`, `review`, `bundle`, `review-page`, `gate`, `promote`, `update`, `doctor`, `mcp`, and `skill` |
| `@devdogsuga/design-kit/eslint`    | A flat config preset that rejects an import of a draft outside a story                                      |
| `@devdogsuga/design-kit/vitest`    | Assertions for color contrast and story coverage                                                            |
| `@devdogsuga/design-kit/storybook` | Storybook config factories, status badges, and blocks for token pages                                       |
| `@devdogsuga/design-kit/prototype` | `<PrototypeCanvas />`, which shows design variants side by side                                             |
| `schema.json`                      | JSON Schema for `design-kit.json`, the config file in each app                                              |
| `design-review.schema.json`        | JSON Schema for `design-review.json`, the designs to choose from                                            |

The package has no root entry, so `import "@devdogsuga/design-kit"` fails.

## Setup

`init` adds the script `review`, which starts the review studio, unless `package.json` has a script with that name. It also adds `design-kit update --on-prepare` to the `prepare` script in `package.json`. After an install, that script offers to update the generated files when the package is newer than they are. Pass `--no-prepare` to leave the script out. Pass `--disable-telemetry` to persist `disableTelemetry: true` in `design-kit.json` so `.storybook/main.ts` stays managed by `design-kit update`.

In a Git repository, an interactive `init` also asks whether to add the two workflows of [the check on GitHub](#the-check-on-github). Pass `--github-workflows` or `--no-github-workflows` to answer without the question. A run that is not interactive adds them only with the flag.

When the app has no `components.json`, `init` looks at your CSS files first.

- If `design-kit.json` already names the theme file, or one CSS file imports Tailwind CSS and has your own variables or rules, `init` writes `components.json` with that file, the first import alias of the source folder in `tsconfig.json`, and the style `radix-nova`. It does not change your styles.
- If one CSS file only loads Tailwind CSS, and no other file sets variables or names that import, `init` runs `shadcn init` with the preset `nova`. That adds packages, writes the variables of the preset to the file, and can load its font in the root layout. Look at those files before you commit. To choose another preset, run `shadcn init` yourself before `init`.
- In any other case `init` stops, says why, and changes nothing. Create `components.json` yourself then.

When `components.json` has an alias that `tsconfig.json` does not have, `init` stops before it creates `design-kit.json`, and names both. In an app that is set up already, `doctor` reports the alias. An alias that starts with `#` may come from `imports` in `package.json` instead. `utils` and `components` may also name a package of the app.

For the alias `#ui`, write the entry `"#ui/*": "./src/ui/*.tsx"` in `imports`. Then TypeScript and Vite find `src/ui/button.tsx` for `#ui/button`. Node finds the same file, but it cannot run a `.tsx` file without a loader for JSX. An entry for a folder or its index file, such as `"#ui": "./src/ui/index.ts"`, also gives Design-Kit the folder. With such an entry, or with `"#ui/*": "./src/ui/*"`, TypeScript does not find `#ui/button`. `add`, `update`, `promote` and Approve in the studio check each import that they write through an alias of `tsconfig.json` or `package.json`. They ask where it leads in TypeScript, and in the dev server and a build of the app and of its Storybook. When one of them does not find the file of the component, they write a relative import. That also holds when an entry of its own, such as `"#ui/button": "./src/legacy/button.tsx"`, or a condition, such as `production` or `storybook`, leads it to another file. When `package.json` has `imports`, Vite looks for each import that starts with `#` only there, so an entry in `tsconfig.json` alone is not enough for `#ui`. When neither file has the alias, it may come from the Vite config, which the commands do not read. They then write the alias without this check. `update` keeps a component as it is when someone changed an import so that it leads to another file. shadcn ignores an entry with text after the `*`, such as `"#ui/*.js"`. When there is no other entry for the alias, or an entry names a file that is not an index file, `init` stops and names the entry to add.

In a repository with several apps, run each command in the folder of the app, or pass `--cwd <folder>`. Each app has its own `design-kit.json`, Storybook, and approvals. Unless you pass `--no-skills`, Storybook installs its skills once, usually in the root of the repository.

In an interactive terminal, `init` asks which color schemes the app supports. Select `light`, `dark`, or both. Pass `--color-schemes` to answer without the prompt. When `dark` is the only scheme, Storybook's docs pages use the dark theme.

When `paths.theme` uses unconditional `@import` rules for local or package `.css` files, `init`, `doctor`, and the Vitest contrast checks follow those imports in cascade order. A file that the cascade applies twice counts twice, and the later copy wins. As in a browser, an `@import` after any rule other than `@charset`, another `@import`, or `@layer a, b;` does not count. An `@import` of a theme file with `layer` or `layer(name)` stops the check with an error, because Design-Kit cannot measure the precedence of cascade layers. List those files in `cssFiles` instead, or remove the `layer` modifier.

The contrast checks find a dark theme under the selector of `@custom-variant dark`, `.dark`, or `[data-theme="dark"]`, alone or after `:root` or `html`, and not inside `@media`. For another one, such as `body.dark`, pass `scopes: { base: [":root"], dark: [":root", "body.dark"] }` to `defineDesignKitTests()`. When `colorSchemes` lists both schemes and the contrast test finds no dark theme, it fails, and `doctor` warns. To measure only the light theme, pass `scopes: { base: [":root"] }`.

`init`, `doctor`, and `update` take the selector of the dark theme from the same function as the contrast checks without `scopes`, and then `init` records both color schemes. The theme switcher that they generate in `.storybook/preview.ts` sets what the rules with that selector read. That is a class, such as `dark` for `.dark` and `:root.dark`, or an attribute, such as `data-theme="dark"`. For the light theme the attribute is `light`, or `default` when the dark theme itself uses the value `light`. When the rules need something else, such as `[data-dark]` without a value, you write the decorator. `doctor` reports `theme.dark-switch` for such a theme when the app has both color schemes and `.storybook/preview.ts` is still the generated file. After any edit to that file, `doctor` does not check whether its switcher works. A run of `init` keeps the `colorSchemes` of an existing `design-kit.json`. If an earlier version recorded only `light` for such an app, pass `--color-schemes light,dark` once, and then run `design-kit update`.

When `components.json` points `aliases.utils` at an existing local helper file that exports `cn` and does not import `cn`, and `package.json` does not declare `cn`, `init` skips installing the `cn` package. `add` and `update --apply-components` then rewrite bare `cn` imports in drafts, hooks, and downloaded registry stories to `aliases.utils`. Every name that a file imports from `cn` must be exported by the helper. Otherwise `add` rolls back with `add.unsupported-utils-import`, and `update` skips the component with `update.unsupported-utils-import`.

### Package managers

The commands in this README use npm. Replace `npx --no --` with the start for your package manager, and `npm run` with `pnpm run`, `yarn run` or `bun run`. Corepack stops `npm` and `npx` in a project whose `packageManager` field names another one. The first `init` needs a command that downloads the package, and every later command runs the one that the app installed. `init`, `update`, and `design-kit skill` write the commands in the skills with the runner of the project.

| Project          | First install                          | Start of each later command |
| :--------------- | :------------------------------------- | :-------------------------- |
| npm              | `npx @devdogsuga/design-kit init`      | `npx --no --`               |
| pnpm             | `pnpm dlx @devdogsuga/design-kit init` | `pnpm exec`                 |
| Yarn 2 and later | `yarn dlx @devdogsuga/design-kit init` | `yarn exec`                 |
| Yarn 1           | `npx @devdogsuga/design-kit init`      | `yarn --silent exec --`     |
| Bun              | `bunx @devdogsuga/design-kit init`     | `bunx --no-install`         |

`npx --no --` runs the `design-kit` that the app installed, and the `--` passes every later flag, such as `--json`, to `design-kit`. In Yarn 1, `--silent` keeps the Yarn banner out of stdout, so `--json` output still parses, and `--` passes every later flag to `design-kit`.

Design-Kit finds the package manager in the app directory and the folders above it, up to the git root. Without a `.git` entry, as in an archive or a Docker build, it looks up to the closest workspace root, which has `pnpm-workspace.yaml` or a `package.json` with `workspaces`. A `packageManager` field in `package.json` wins over a lockfile. In a project with neither, `init --package-manager <name>` writes `packageManager` to `design-kit.json`, and later commands use that name until a lockfile or a `packageManager` field exists.

Yarn 4 never runs `prepare` when you install a workspace. It runs only `preinstall`, `install`, and `postinstall`, whatever the value of `enableScripts`. In a Yarn 4 repository, the other `design-kit` commands, Storybook, and the Vitest tests still report an outdated version.

### Automatic updates

To keep Renovate PRs up to date automatically, add a `postUpgradeTasks` rule in `renovate.json` or a workflow step that runs `npx --no -- design-kit update --yes` when `@devdogsuga/design-kit` is bumped. This example is for npm:

```json
{
  "packageRules": [
    {
      "matchPackageNames": ["@devdogsuga/design-kit"],
      "postUpgradeTasks": {
        "commands": ["npx --no -- design-kit update --yes"],
        "fileFilters": ["**/*"],
        "executionMode": "branch"
      }
    }
  ]
}
```

### Check the setup

`npx --no -- design-kit doctor` checks the config and the generated files, and writes nothing. It exits with 1 for an error. With `--strict`, a warning counts too. Information never counts. `--approvals` runs only the checks `approvals.*` and the one of `design-kit.json`, and starts no other program. These checks are about the review and the deprecated options, and need no running Storybook:

| ID                                 | Severity    | Meaning                                                                                                                                                                                                                                           |
| :--------------------------------- | :---------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `review.designs-invalid`           | Error       | `design-review.json` has a mistake, and the studio approves nothing until you fix it. One line for each. Doctor does not ask Storybook, so it cannot see an id that has no stories. The studio shows that, and `list_work` names it in `problems` |
| `review.state-linked`              | Error       | `.design-kit` is a link, so `review` refuses to start                                                                                                                                                                                             |
| `review.not-ignored`               | Warning     | Git has or would add a file in `.design-kit/`, which holds the private review and the token for agents                                                                                                                                            |
| `approvals.outdated`               | Warning     | An approved component has changed                                                                                                                                                                                                                 |
| `approvals.orphaned`               | Warning     | The component of an approval no longer exists                                                                                                                                                                                                     |
| `approvals.unbuilt`                | Warning     | A generated file of another package is missing, so an approval cannot be checked                                                                                                                                                                  |
| `approvals.unreadable`             | Warning     | An import in a Sass or Less file leads to no file, so an approval cannot be checked                                                                                                                                                               |
| `approvals.invalid`                | Warning     | An approval file is damaged                                                                                                                                                                                                                       |
| `approvals.unreviewed`             | Information | `promote` moved the component without a review in the studio                                                                                                                                                                                      |
| `approvals.absent`                 | Information | Components in the `ui` folder have a story and no approval file. One line has the count and the first five names. It does not show while an approval file is damaged                                                                              |
| `recovery.open`                    | Warning     | [A killed command](#after-a-killed-command) left files half changed                                                                                                                                                                               |
| `storybook.addon`                  | Warning     | `.storybook/main.ts` calls only `createStorybookViteConfig()`, and [the addon for the previews](#storybook-options) is missing                                                                                                                    |
| `storybook.annotations-deprecated` | Warning     | The Storybook config uses [the option `annotations`](#prototype-comparison-and-annotations)                                                                                                                                                       |
| `prototype.canvas-deprecated`      | Warning     | A file uses [`PrototypeCanvas`](#prototype-comparison-and-annotations)                                                                                                                                                                            |

The last two read the source of the app and can miss a use, such as options that `.storybook/preview` imports from another file. They do not look for `createAgentationDecorator`, which is deprecated too.

## Adopt existing components

A component that was in the `ui` folder before Design-Kit can stay there. While `storyCoverage.exclude` in `design-kit.json` lists it, its story may be missing, `proposed`, or `open`. `promote` requires `proposed`, so settle the questions in an `open` story and change its tag to `proposed` first. Pass `design-kit doctor --strict --allow-baseline` in CI to fail on errors and other warnings while still allowing the adoption exclusion list.

1. Run `npx --no -- design-kit add <name>`. It writes a starter story beside the component and does not change the component file. You can also write a story with the `proposed` tag yourself.
2. Edit the story to show the component's real states, and have a person review it.
3. Approve it in the [review studio](#review-studio), or run `npx --no -- design-kit promote <name>` after the review. Both leave the component in place, change the story's tag to `agreed`, and remove the component from `storyCoverage.exclude`. Only the studio writes an approval, so only then does `doctor` report a later change of the component. `promote` writes [a file that says that nobody reviewed it there](#proposed-and-approved).

## Review studio

`design-kit review` opens a page that shows every story of the app. It starts the app's Storybook on a free port, prints a private link to stderr, and opens the link in a browser. It opens no browser in CI, with `--json`, or without an interactive terminal. Press Ctrl+C to stop both.

```sh
npx --no -- design-kit review
```

The studio uses port 4400, or a free port when 4400 is in use. `--port <number>` picks another one. `--no-open` leaves the browser closed. Only this computer can open the studio, and it shows the app only with the private link of the current run.

- The list on the left has each component and each MDX page. The folders in `design-kit.json` decide the groups.
- The bar above the previews picks the device, the theme, and the story. To see several side by side, turn on Compare in the upper left corner of the canvas, or hold Ctrl or Command and click. Each frame shows the size of its device.
- The panel on the right edits the props of a story. An edit changes the preview and not the code.
- The address keeps the item, its stories, devices, and themes. The Back and Forward buttons of the browser move between items, and a link opens the same view while the studio runs.

Each preview is a page of Storybook at the real width and height of the device, so media queries work as they do in the app. The studio hides the empty space around a small component.

In the studio's previews, a link to another page does nothing, and the Agentation toolbar stays off.

An edit shows in the previews at once. A check, a mark or an approval of an item counts only when Storybook started after the last change to the files behind that item. These files are:

- the item's own files, each other file that its preview has loaded, and each style sheet that Vite compiled into its styles
- the style sheets of the theme, each file in `.storybook/` except the `manager`, `.lock` and `.tsbuildinfo` files and the caches, and what those files import
- settings and manifests, such as `package.json`, `vite.config.ts`, `tsconfig.json` and `.env`, also a new one
- installed packages, and all public files, also a new or a deleted one
- each file of the repository that is no script and no document, when a style sheet of the item uses `data-uri()`, `image-size()`, `image-width()` or `image-height()` of Less
- a new or deleted file that changes where one of their imports leads, such as `card.ts` beside `card/index.ts`

An edit to another component does nothing to the item. That also holds when both are behind one index file and the preview has loaded both, as in [What opens an approved item again](#what-opens-an-approved-item-again). Design-Kit asks Vite which file imports which, after every alias, plugin and `import.meta.glob`. The other component counts too when Vite says that a file of the item imports it, when the app uses another builder, and when a file of the item has an `import()` with a computed path, because Vite does not follow all of those. A file that a preview still loads counts for an item until the preview says which story it is for. While a preview still loads a file that it asked for before your click, the studio saves no mark, names the file, and asks you to try again. After an edit to a file of the list, Storybook starts again when someone needs a result for the item. That is when the item is on the screen, when you mark or approve it, or when a check of it has a result. The studio first waits until these files did not change for one second. When a file changes again during each start, this wait grows to 30 seconds. While it waits, the studio names the file that changed last. It never starts Storybook again while an approval runs.

A restart keeps your comments, decisions and unsaved note, and the marks whose files are still the same. Vite prepares its packages again at each start of the studio's Storybook, so no copy of an old package stays. When two studios are open for one app, the previews that open in one of them can stay empty while the other one starts, and the studio opens them again by itself. An edit ends the review only when Storybook then fails to start four times in a row. When Storybook stops by itself, the review ends too.

The studio cannot see these cases:

- A plugin mixes old and new code in one answer.
- A plugin reads a file that is not behind the item, and tells Storybook nothing about it.
- A plugin has a cache of its own on the disk that survives a restart.
- A file of an installed package has several hard links, and an edit in place keeps its size and restores its old time.

The review needs a `node_modules` folder. Storybook 11 does not support Yarn Plug'n'Play.

The Settings button sets the theme of the studio in this browser, and edits `design-kit.json`. A save changes only the settings that you edited, and keeps your comments. The studio refuses a save while an approval or another Design-Kit command runs. When the generated Storybook files have to change too, the window names the command to run, and says when to start the studio again.

### Review and approve

The Review tab lists every item without an approval that counts. An item goes through seven steps:

1. Design decisions. Choose one design, or keep several as a prop or an A/B test. [Designs to choose from](#designs-to-choose-from) says how to list them.
2. Requested changes. Send the choices as changes. When a change is in the code, confirm it or send it back.
3. Dependencies. Approve the items that this one uses first.
4. Variations. Approve each story on each device and in each theme. Approve waits until the preview has rendered the current code at the current size. When a file changes just after you approve a variation, the studio takes that approval back and asks you to look again. A story that fails to render cannot be approved.
5. Checks. Storybook runs axe and the play functions. Fix each failed rule, or waive it for one story. A story that did not render cannot be waived. An MDX page only has to load. [Checks](#checks) has the details.
6. Comments. A blocking comment holds up its item until you resolve it. A suggestion holds up nothing. When the last comment is resolved, an earlier approval counts again if nothing else changed.
7. Approve.

The variations of a story with a blocking comment get no approval until you resolve the comment. Approve & Next skips them.

Approve writes an approval file with your `user.name` from Git, in the field `proposedBy`. When the component is a draft, Approve also does the work of `promote`: it moves the files, updates the imports, and runs ESLint and the story tests. If a step fails, every file stays as it was. Withdraw approval deletes the approval file, keeps your decisions in the review, and changes the story's tag from `agreed` back to `proposed`. A component in the `ui` folder also goes back into `storyCoverage.exclude`, because the story coverage test needs it there. The component stays in its folder. The window lists the files first, and if a step fails, every file stays as it was. When Design-Kit cannot read or change the story's tags, it withdraws nothing and says what to correct. When the default branch has the approval, it keeps it until you merge the change.

A move can change the Storybook id of a component. Approve then writes the new id to `design-review.json`, and to the approvals of other items that share a decision with it. `design-kit promote` does not, because it cannot ask Storybook for the id. It warns with `promote.design-id` when the file names the old one. Both update the approvals of other items whose files they move or rewrite, so those stay valid.

#### Proposed and approved

After Approve, an item is Proposed. It is Approved when the default branch has the same approval file, so a merged pull request makes the difference. The studio compares the file on disk with the one at `origin/HEAD`, or at `origin/main` or `origin/master` when `origin/HEAD` is not set. It reads what the last `git fetch` brought and never fetches itself. Without a remote, every approval stays Proposed. An item that changed after its approval is "Changed since approval" in both cases. A proposed item holds up no other item. Agents still get the status `Approved` for both. `get_item` says which one it is in `approval.standing`.

`design-kit promote` without the studio writes an approval file with `"reviewed": false` for each component that has no approval. The studio then says "Promoted without a review" and asks for one, and the file counts as no approval. Approve replaces it. `proposedBy` in that file names the person who ran `promote`, or "Unknown" when `user.name` in Git is empty or an email address. The file name comes from the path of the story, so it can differ from the id in Storybook.

| Path                 | Contents                                                                                                       | Git                                                                                                                                                                                                   |
| :------------------- | :------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-approvals/`  | One approval file for each approved item                                                                       | Commit it                                                                                                                                                                                             |
| `design-review.json` | The designs, and the decisions for the reviewer. The file is optional                                          | Commit it                                                                                                                                                                                             |
| `.design-kit/`       | The review so far on this computer, the address of the running studio for agents, and the files for a recovery | Ignored. The folder has its own `.gitignore`. Prettier does not read that one, so `init` also adds the folder to the `.gitignore` of the app. In an app from before 0.5.0, add `.design-kit` yourself |

### Checks

When a play function fails in a preview, the studio runs the story test of that story at the same size and in the same theme, and the result of the test counts. A story in the studio gets no keyboard focus from Chrome, and a story test has a page of its own. This needs `createStorybookTestProject()` from this version in the Vitest config. If the test cannot run, the failure stays and its text says why. When only the story test passes, the Variations step shows "Story test passed", because the preview then may show another state than the story ends in.

- A failed play function stays open until its story test passes or you run the checks again. A preview that you open later does not clear it.
- In a preview, `prefers-color-scheme` follows the theme of that preview. In a story test it is light, unless `contextOptions` sets `colorScheme`.
- Storybook runs a play function before `withThemeByClassName` sets the class, so a play function cannot tell the dark theme from the light one. Axe runs after it.
- When the app has `@storybook/addon-a11y`, a story that sends no axe result stays open, unless it turns axe off. Without the addon, a finished story counts, and the panel says that axe is not installed. A later run without an axe result opens the check again.
- Check results that an earlier version saved do not say which theme they had, so those checks run again.

### What opens an approved item again

These changes open an approved item again. `design-kit doctor` reports a changed file as `approvals.outdated`.

- An edit to the component, to its stories, or to a file that it imports at any depth. An edit to a button also opens every item that uses the button. An index file, which only exports from other files, is an exception. An import of a name from it counts the file that has the name. It does not count the files of the other exports, although a build loads those too, because each new component would then open every item. An import of the whole index file, such as `import "./ui"`, `import {} from "./ui"` or `export * from "./ui"`, counts all of its files and their order. A file that is only behind `import type`, `export type ... from` or `import("./x").T` does not count, because a build leaves those out, except with `emitDecoratorMetadata`. With that setting, a build writes types into a class that has decorators, so every file with types counts for an item that uses such a class. `import { type T }` does not count either, unless the settings have `verbatimModuleSyntax` or the older `importsNotUsedAsValues`. A build then keeps the import without the name, and it runs the file and everything that the file loads. All of those files count. So with that setting, `import { type CardProps } from "./ui"` makes an item depend on every component of the index file, and `import type { CardProps } from "./ui"` on none. The settings come from the nearest `tsconfig.json`, its `extends`, and the projects that it references for the same folder. When Design-Kit cannot read them, the files count too. When an import takes a value and a type from an index file that gives the type only as a type, the file that declares the type counts if the index file also runs it. An approval from 0.5.0 lists the files behind types too. That alone does not end it. It ends when such an import runs a file that the approval does not list. An edit to a type ends it only when the edit takes an import out of that file, because Design-Kit cannot tell whether the item used the other file in another way. While such a file of another package is not built, that approval waits for the build, as before.
- An edit to a file that a Sass or Less file of the item imports at any depth, with `@use`, `@forward`, `@import` or the mixin `load-css` of `sass:meta` in Sass and with `@import` in Less. Design-Kit looks for the file as Vite does, with partials and index files in Sass, and with the aliases of tsconfig.json and package.json. When Sass loads another file without Vite, that file counts too. An example is `_colors.import.scss`, which Sass loads for `@import "colors"`. A mixin of the app with the name `load-css` blocks no approval. An image or a font counts too, in `url()`, in `image-set()`, and in `data-uri()` and `image-size()` of Less. Its path can have spaces, escapes and percent codes. It does not count when its path has a variable. When an import leads to no file, or its path has a variable, nobody can approve the item, and the reason names the file and the import. This happens when Vite finds the file through `loadPaths` in Sass or `paths` in Less. Write the path relative to the file that imports it. Version 0.5.0 did not follow these paths, so a component whose Sass or Less names another file needs a new review after the upgrade.
- An edit to a part of the theme that the item depends on: a token or class that its files name, whatever those read, and every rule that applies to all elements. A rule for a class that no component names, such as `.hero` of a page, opens every component, because the page may set that class around them. So does a rule for an attribute alone, such as `[data-kind="build"]`. Finish the CSS of the pages before the review, or keep it out of the theme, in a CSS module that the page imports. When a component names the class, the rule opens only the components that name it, also when other code sets it on `body`. A page of documentation depends on the whole theme. An edit that changes the order of the CSS layers opens every component. So does a new `@layer` block without a name. A rule that moves from one such block to another opens the items that use it. A comment, or a new token that nothing names, opens no component. The studio also finds a class name that code joins from two pieces, but not one from three pieces, from single letters, or with a piece that ends in the middle of a word, as in `"mulberr" + "yRibbon"`. Tailwind does not find such a class either. When Design-Kit cannot tell, the edit opens every item.
- An edit to a file of another package in the same Git repository that the item, the theme or `.storybook` imports, also when Git ignores that file. When the file is missing, the studio says which package to build. Until then nobody can approve the item. The approval counts again after the build if nothing else changed.
- An edit to `imports` or `exports` in a package.json that leads an import of the item to another file. Other edits of package.json open nothing. When `imports` of the app name one file for the dev server and another one for a build, as with the condition `production`, both files count.
- Another size for a device in `design-kit.json`.
- A change from two color schemes to one, or back. With one, the previews get no theme.
- Another choice for one of its decisions, or a new decision about it. An edit to a design that the decision compares opens the item only when the item's own files import it. When a decision is settled and its items are approved, you can delete the stories of its designs and remove it from `design-review.json`. The approvals stay valid.
- A check that fails later. Fix it or waive it, and the same approval counts again.

The studio does not follow `import.meta.glob`, a computed `import()`, `resolve.alias` in the Vite config, imports that `additionalData` in the Vite config adds to Sass and Less files, imports in Stylus files, `@plugin` in Less, or packages in `node_modules`. It also does not follow a folder entry such as `"#x/"` in the `imports` of package.json, and it does not notice when two aliases in tsconfig.json change places. For `url()` in a style sheet, it reads package.json with the conditions for `@import`. A change there does not open an item again. A new picture in `public` under the same address does not open one either, but [the check of a pull request](#check-a-design-review) notices it. When `x.ts` and `x.tsx` lie side by side, a vinext app can load another file than the review shows, so give them different names.

### Comment on a preview

Inspect works as in the developer tools of a browser. Click Inspect in the upper left corner of the canvas, or tap I. Then point at an element to see its component, and click it to write a comment. After that click Inspect is off, so you can use the component again. Hold I to pick several elements. Escape turns Inspect off, or closes the box and keeps the text. Enter saves the comment, and Shift+Enter starts a new line. With the keyboard, turn on Inspect, focus a control in the preview and press Enter.

- A comment is blocking, unless you choose Suggestion.
- The box lists the components around the element. The comment belongs to the item in the preview until you choose an inner one. A comment on an inner component holds up that component. The box says when this opens approved items again.
- Each comment has a pin with its number in the preview where you wrote it. The pin follows its element. A gray dashed pin means that the element is gone, or that it shows only after an interaction, such as a dialog.
- A click on a pin opens the thread. There you can reply, edit, resolve or delete the comment. A click on the place in the thread restores the story, the design, the device, the theme and the props.
- The buttons in the lower right corner of the canvas zoom, and turn the animations (M), the pins (P) and the full screen (F) on and off.
- The keys also work while the focus is in a preview, except in a text field, a list or a menu of the app.

Agents see a comment only after you click Send feedback. The button sends the comments that the item's panel lists, and the item's requested changes. Send all feedback, in the search with Ctrl+K, sends those of every item. When the app loses an item, the item list gets a button that opens its comments, and Send all feedback leaves them out. The studio shows a message when an agent replies or says that it addressed a comment. You still resolve the comment yourself.

When Approve gives a draft a new id, its comments follow. A comment that someone saves later follows too, also after you withdrew the approval in the studio. A comment on a later draft with the same id stays with that draft, and follows it when that draft gets a new id too. For a moment, Storybook can still list a draft whose file is gone. The studio then knows the draft from when it last saw the file. When it never saw that file, or when Storybook lists a second file with the same id, nobody can tell which draft a comment is about. The studio then does not save the comment. It keeps your text in the box and asks you to pick the element again.

### Designs to choose from

`design-review.json` is next to `design-kit.json`. Its `$schema` can point to the schema in the package:

```json
{
  "$schema": "./node_modules/@devdogsuga/design-kit/design-review.schema.json",
  "schemaVersion": 1,
  "designs": [
    { "id": "calm", "name": "Calm" },
    { "id": "bold", "name": "Bold" }
  ],
  "items": [
    {
      "id": "ui-banner",
      "name": "Banner",
      "versions": {
        "calm": "designs-banner-calm",
        "bold": "designs-banner-bold"
      }
    }
  ],
  "decisions": [
    {
      "id": "banner",
      "name": "Banner",
      "items": ["ui-banner"],
      "options": { "calm": "A thin line", "bold": "A filled block" }
    }
  ]
}
```

The ids of items and versions are the component ids of Storybook. A draft that is a version of an item is not in the lists on its own. A component in the folders `paths.ui`, `paths.components` or `paths.routes` stays in the lists, because the app uses it and it needs a review of its own.

The stories of a design have to be in one file. Otherwise nobody can approve the items of a decision that shows it. When someone edits a design, an open page refuses an Approve or a choice until it has loaded the edit. Then compare the designs again, because the studio does not ask for that. An edit during Approve stops it.

A new name, description or option text opens a decision again, and so does a new name for one of its designs. A new item keeps the choice, and its change has to be sent and built again.

### Preview the site

Site preview, in the top bar, shows the app's own pages at the size of each device. The studio starts the app's Vite server on a free port when you open the view, so your own dev server can keep running. A link that you click on one device opens on every device that shows the same page. The Back and Forward buttons of the browser move between pages.

- The page selector lists the pages from the route files of TanStack Router or vinext, in the folder `paths.routes`. An app with another router shows its start page and what its links open, and its selector is empty. In the search with Ctrl+K, `/` lists them too, and `!` lists the review steps. A route with a required parameter needs an example path in `design-kit.json`:

  ```json
  { "review": { "pages": { "/events/$id": "/events/42" } } }
  ```

- See it on the site, in the panel of a component, lists the pages that import it and outlines it on the page. Two components in one file get their outlines together.
- Inspect and comments work as in the Library. A comment is about the page, unless you choose a component around the element in the box. When the page outlines a component, a comment inside the outline is about that component. A page with a story is an item of the review, so a comment on it goes to that item. The pin shows only on the device and theme where you wrote the comment.
- A page has no approval, so a comment on it holds up nothing. You mark it as Must fix or Suggestion, and agents see which one it is. A blocking comment on a component holds up the approval of that component, and the box says so before you save.
- The Details panel lists the comments on the pages on screen, and below them those on every other page. A click on the place of a comment opens its page. The item list has a button that leads there. Comments on `/events/1` and `/events/2` are in one list when one route opens both. When a page is gone, its comments stay in the panel, under the paths that the page selector does not have.
- Send feedback in that panel sends the comments that it lists, and Send all feedback includes the comments on pages. Agents get the path, the route and the file of the page.
- A link to another site does not open. The studio shows where it leads.
- The site gets the environment of the command, so `with-env design-kit review` works. With the Vite plugin of Cloudflare, also set `CLOUDFLARE_INCLUDE_PROCESS_ENV=true`, or the Worker does not get those variables. The preview does not sign in for you. When your own dev server on `127.0.0.1` gives you a session cookie, the preview uses it too, because a cookie counts for every port of a host. A form can change real data that the app reaches. With Cloudflare, it works on a copy of the local data from its start. The Vite plugin, `getPlatformProxy` and a Worker that a plugin starts through wrangler share that copy when they share the data in your app, also through a link. The copy leaves out the traces of requests in `observability` and the preview's own cache. When another program keeps changing the data during the copy, the preview does not start, and the error names the folder. When a version of wrangler does not let the preview give a Worker the copy, the Worker does not start and the error says why. A program that a plugin starts, such as `wrangler dev`, uses the app's own data.
- The preview answers only on your computer. It opens no Cloudflare tunnel, also when the config of the app asks for one. Vite, its WebSocket and every server that a plugin starts in the same process listen on `127.0.0.1` or `::1`, whatever host the config or a plugin sets. A program that a plugin starts, such as `wrangler dev`, has the address that the app gives it.
- Remote bindings of Cloudflare, such as one with `"remote": true` in `wrangler.jsonc`, are off in the preview, because they reach the real service. They are not part of the copy. D1, KV, R2, queues and email then work locally, without the real data. A service works only while its Worker runs on your computer. A binding without a local form, such as `ai`, fails when a page uses it. To use the real services, set `review.remoteBindings` to `true` in `design-kit.json` and run the command again. This also covers a Worker that a Vite plugin starts with `unstable_startWorker` or `unstable_dev` of wrangler, whatever the name of its config file. While they are off, wrangler cannot call Cloudflare's API from the preview. When the preview cannot turn a binding off, it does not start and says why.
- The theme sets `prefers-color-scheme` and the class or attribute that `.storybook/preview` sets. The studio reads that from the source, so `withThemeByClassName` or `withThemeByDataAttribute` needs its `themes` written out in the call. It does not change a theme that the app keeps in local storage.

The preview does not support a Vite `base` other than `/`, and does not list the `@slot` pages of vinext. A form that sends data with POST adds a history entry of its own. While you type in a field that changes the address, the other devices load the page again.

### Device sizes

`review.breakpoints` in `design-kit.json` sets the preview sizes in CSS pixels. You can also change them in the settings of the studio, which say how many approved variations and items the new sizes open again. A device that is missing keeps its default size: 1280 by 800 for `desktop`, 768 by 1024 for `tablet`, and 375 by 812 for `phone`.

```json
{
  "review": { "breakpoints": { "tablet": { "width": 820, "height": 1180 } } }
}
```

### Work with agents

`design-kit mcp` connects a coding agent to the studio that runs for this app. Add it to the MCP config of the agent. The config has no token and no port, so you can commit it:

```json
{
  "mcpServers": {
    "design-kit": {
      "command": "npx",
      "args": ["--no", "--", "design-kit", "mcp"]
    }
  }
}
```

Connect an agent, in the search of the studio with Ctrl+K, shows these settings with the command of your package manager. You can also take the command and its arguments from [Package managers](#package-managers). In a pnpm project `command` is `pnpm` and `args` is `["exec", "design-kit", "mcp"]`.

Start the agent in the folder that has `design-kit.json`. It can start before the studio. Until `design-kit review` runs, each tool call says to start it.

An agent can list its work, reply, add a comment, and say that a comment or a change is addressed. When you change the comment after the agent read it, the agent has to read it again before it can say so. It cannot approve, resolve, waive or decide. When you delete a sent comment, the agent hears that it is resolved. While an approval file is damaged, agents and the webhook hear nothing about its item.

`npx --no -- design-kit skill` prints the `design-system` skill, which tells an agent how to write the stories, list the designs, and answer the feedback. `init` installs it for agents that read `.agents/skills` or `.claude/skills`.

The studio also answers MCP over HTTP at `/mcp`. The address and the token for agents are in `.design-kit/studio-<process id>.json`. Only your user can read that file, and the studio removes it when it stops.

For an agent without MCP, open Connect an agent in the search with Ctrl+K, and choose Copy as Markdown.

### Webhook

Set both variables before `design-kit review` to send each event of the review to an address:

| Variable                    | Contents                                            |
| :-------------------------- | :-------------------------------------------------- |
| `DESIGN_KIT_WEBHOOK_URL`    | An address that starts with `http://` or `https://` |
| `DESIGN_KIT_WEBHOOK_SECRET` | The key for the signature                           |

A webhook can leave this computer. Its body has the ids and names of the item, comment or change, and the role and name of the person or agent. It never has the text of a comment.

Each request has the headers `X-Review-Event`, `X-Review-Id`, `X-Review-Timestamp` and `X-Review-Signature`. The signature is `sha256=` and the HMAC-SHA256 of the timestamp, a dot and the body. The studio sends events in order. It tries five times when the receiver does not answer, or answers with 408, 429 or a 5xx status, and then goes on with the next event. A studio that stops sends the rest after its next start, and can then send one event twice, so ignore an `X-Review-Id` that you already have. When the studio starts again after its saved review was damaged, the webhook can miss the first event.

### Git hosts

A design review of a pull request is one normal comment on it, and a status shows the result. You name the host, and Design-Kit never guesses it from an address. This table shows what each host can do:

| Part                                    | GitHub                                                                  | GitLab, writes not tested                                           | Local                                             | What happens without it                                                 |
| :-------------------------------------- | :---------------------------------------------------------------------- | :------------------------------------------------------------------ | :------------------------------------------------ | :---------------------------------------------------------------------- |
| Read the change and its normal comments | Yes. A public repository needs no token                                 | Yes. A public project needs no token                                | Yes, from Git and `.design-kit/reviews/`          | Every host has it                                                       |
| Add a comment                           | With a token                                                            | With a token                                                        | Yes                                               | You copy the text and paste it into the pull request                    |
| Know that someone edited a comment      | Yes. Without a token, any later change of the comment counts as an edit | Yes                                                                 | No. Whoever can edit the file can write every one | The review counts as it is                                              |
| Comment on a line or a file             | Lines in the diff, and whole files                                      | Added and removed lines, and whole files, but not in a renamed file | No                                                | The text goes into the comment of the design review, with the variation |
| Reply to a thread and resolve it        | Yes                                                                     | Yes                                                                 | No                                                | A later comment says what is done                                       |
| Submit the host's own code review       | Approve, request changes, comment                                       | Approve                                                             | No                                                | You use the review page of the host                                     |
| Know who may approve                    | Write access or more                                                    | The role Developer or higher                                        | Everyone on this computer                         | Every host has it                                                       |
| Show the result                         | A commit status                                                         | A commit status                                                     | A text and an exit code                           | Every host has it                                                       |

- **GitLab.** Design-Kit read public merge requests on gitlab.com in a test. Nobody has tested the parts that need a token: comments, roles, approvals and the commit status. They follow the API documentation of GitLab 19.8. The address of your GitLab has to start with `https://`. A commit can have several pipelines, so the commit status needs the number of one, `pipelineId`. Comments on a single commit do not count as reviews.
- **A pending review on GitHub.** While you have a review there that you did not submit, GitHub refuses your comments on lines and files. A normal comment still works.
- **Local.** Each branch has a file of its own in `.design-kit/reviews/`, and so has each commit without a branch. Git ignores the folder, so a review stays on this computer.

### Check a design review

`design-kit gate --host local` compares the last commit with its merge base with the default branch. It says whether the design review of the changed components passed, and exits with 0 when it did and 1 when it did not. A wrong flag, a damaged config, a missing default branch and every other error exit with 2. Files that are not committed do not count, and the command says so when there are some. It needs the packages of the app, and runs no hook, filter or code of the change.

With `--json`, the field `gate` has the state, the text, and each changed component with its review hash. A review that waits is no error, so `diagnostics` can be empty while the exit code is 1.

`design-kit gate --host local --add <file>` saves a review from a file and does not run the check. The file has the text of a whole comment, or only its JSON.

In the folder of an app, the command checks that app. At the root of the repository, it checks every app with a `design-kit.json` on the default branch. `--app <folder>` names one, and you can repeat it. Reviews are in the `.design-kit/reviews/` of the folder where you run the command, so run it in the same folder each time. `--out <file>` also writes `gate.json`, which has the result, every component and the diffs of the changed files. A binary file has no diff there, and neither has a file that is too long or one after the limit for one review.

#### The check on GitHub

`npx --no -- design-kit init --github-workflows` adds two workflows at the root of the repository, also to an app that has a `design-kit.json` already. As every run of `init`, it also adds what the app does not have yet, such as the starter components, the skills and the script `prepare`. To add only the workflows, run it with `--yes --components none --no-skills --no-prepare`. `design-kit update` keeps them current. It leaves a file alone that you edited, and prints the diff. It stops with `update.file-changed` when someone changes a file during the update. When your repository has another file at one of the two paths, `init` leaves it alone, adds only the other workflow, and says so. The check needs both.

| Workflow                              | Starts                                                                                                                      | What it does                                                                                                   |
| :------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/design-build.yml`  | With each push to a pull request                                                                                            | Runs the code of the pull request to build its Storybook. Its token can only read                              |
| `.github/workflows/design-review.yml` | After the build, after someone adds, edits or deletes a comment with a review, once a day, and by hand from the Actions tab | Reads the pull request as data, runs nothing from it, and sets the status "Design review" on its newest commit |

To set it up:

1. Merge both files into the default branch. GitHub runs `design-review.yml` only from there.
2. Decide whether to require the status. It is a help for reviewers and no protection. A person with write access can fake it, and a workflow in a pull request can make a check with the same name. Require it only when you trust everybody with write access. To do that, open Settings, Rules, Rulesets on GitHub. Add a rule for the default branch with "Require status checks to pass", and add the status "Design review". GitHub's list may lack the name before the first run. Without the rule, a pull request can merge without a review. Design-Kit changes no setting on GitHub. With or without the rule, look at the first run of `design-review.yml` for a pull request before you merge it. [How strong the check is](#how-strong-the-check-is) has the details.
3. When the lockfile is not at the root of the repository, change the line under "Install the packages" in both workflows to its folder.
4. When your apps import built files of other packages, add their build to `design-build.yml`, for the pull request and for the merge base. Do not add a build to `design-review.yml`.

The build starts for every pull request, also when it changes no file of an app. A required status that never runs would block the merge. In a private repository, these minutes count.

`design-build.yml` also builds the Storybook of the merge base and installs a browser, for the [images before and after](#images-before-and-after). When one of these steps fails, the previews still work and only the images are missing. In a repository with many apps, the ones that the job builds after 15 minutes get no images. The job stops after 90 minutes.

A person then reviews with [a comment that has a record](#the-record-of-a-review). The status links to the review page when you [publish one](#publish-a-design-review), and otherwise to the run. The summary of the run has a line for each component, the components without an approval file, and notes about changes that the check cannot see. The status has one of these results:

| Status    | When                                                   | Text                                                                                                         |
| :-------- | :----------------------------------------------------- | :----------------------------------------------------------------------------------------------------------- |
| `success` | No component changed                                   | No component changed.                                                                                        |
| `success` | Each changed component has an approval                 | 3 components reviewed.                                                                                       |
| `pending` | Some have none                                         | 2 of 3 components wait for a design review.                                                                  |
| `pending` | Someone asked for a change                             | card needs a change, says ada.                                                                               |
| `pending` | The newest review of a person was edited or is damaged | ada has to post the review again or delete it, because it was edited.                                        |
| `pending` | Design-Kit cannot check a component                    | Design-Kit cannot check card.                                                                                |
| `pending` | A run is not at its end, or it failed                  | The check runs. / The check runs again.                                                                      |
| `pending` | Something changed during each of three tries           | The pull request, its reviews or its merge base changed during each try. Run the check again.                |
| `pending` | Another open pull request has the same newest commit   | Close all but one of the pull requests 7 and 9, which have the same newest commit. Then run the check again. |

A review that waits never fails the status, because it waits for a person. When GitHub or Design-Kit fails, the job fails. Its first step takes back an old success, before the install. So a later failure leaves `pending`, and a success that is right comes back at the end of the next run. When GitHub takes the success and its answer gets lost, the job tries to set `pending` too. A wrong success can stay in two cases: GitHub refuses the first requests, or it refuses the last one that would take the success back. The job then fails with a message, and you run the workflow again.

A comment starts a check only when it can have a review, and when its author has write access. It can have one when its text has `json` and `designKitReview`, now or before an edit. So a damaged review counts here too. When GitHub does not say which access the author has, the check runs too, and it sets no success before GitHub answers. For a deleted comment, write access of the person who deleted it is enough too. A commit takes at most 1,000 statuses with one name, and without this rule any person could use them up.

The daily run checks an open pull request when it has no status, when it changed after its last status, or when its last check stopped more than 30 minutes ago. It also checks one whose status waited for another pull request with the same commit, once only one is open. A pull request that waits gets a new status, so the next daily run leaves it alone until it changes again. One that passed is checked again each day, because a person who approved it can lose write access, and nothing on the pull request shows that. This check leaves the status and its link alone when the success is still right. When the install fails, the success stays until the next day. Each such check takes about two minutes of GitHub Actions. The daily run looks at the 200 pull requests with the newest change, and a warning says when there are more.

The workflow runs `design-kit gate --host github --pull <number> --repository <owner/name> --head-dir <folder> --base-dir <folder>` in a checkout of the default branch. The two folders have the files of the newest commit and of the merge base, and the token comes from `GITHUB_TOKEN`. The command exits with 0 when it set the status, also when the review waits, and when the old success is still right. When someone pushes or the merge base changes during the run, it fetches the new commits and starts again, at most twice. It also fetches them when the two folders have older commits at the start. Right before a success, it reads the comments once more, and starts again when other reviews count by then. It also reads them right after the success. When they changed, it sets `pending` and starts again. With `--recheck`, it writes no status when the old success is still right. After the third try it leaves `pending` and exits with 0. With `--out <file>`, it writes `gate.json` before it sets the result, and sets none when that fails. Every error exits with 1 or 2.

A pull request has one status and one record for all apps. The list of apps comes from the default branch:

- An app that only the pull request has is not checked until it is merged. A note says so. The same holds for an app that moves to another folder. When the new app is inside another app, only its new stories belong to it. A story that is on the default branch stays with its app and is still checked. When a pull request adds an app with stories and also deletes a story of another app, the deleted story waits. The same holds when only code names the stories of the new app. When the Storybook config of the new app names its stories as text, only those count. The deleted story could have moved into the new app with a change that nobody sees. Add the new app in a pull request of its own first, and then move or delete the component.
- An app without a valid `design-kit.json` in the pull request holds the status back while other files of the app are there. Delete the whole folder to remove the app. To remove Design-Kit from an app that stays, first stop requiring the status.
- A pull request from before the app had Design-Kit waits in the same way. Merge the default branch into it.
- The author's own approval counts only when each checked app has `review.authorCanApprove` on the default branch.

#### What the check does not notice

These changes hold nothing back. The notes in the summary name the first seven:

- The lockfile, a patch of a package, or the settings of the package manager.
- The config of Vite, PostCSS or Tailwind.
- A file in a `public` folder whose address no component has as text. Only a page can use it, or code that puts the whole address together, such as `` `${folder}/${name}.png` `` or `[folder, "logo.png"].join("/")`. When another component has the address as text, only that one opens, and a note says so.
- Another version of a package in a `package.json`, when no changed component imports it.
- A story that is gone or renamed to something else while its component stays, and an app that moved to another folder. Only a component with a story in a checked app needs a review. A story that is gone waits only when a new app could show it, when a link or a submodule took the place of its folder, or when its file is still there and only code names the stories.
- An edit of a story that only the code of the Storybook config names, or that is outside the app. A note also says when code can add stories to a list.
- An edit of a file behind a story of another type than TypeScript, JavaScript, MDX, Vue, Svelte or Astro, such as `.marko`. When the config of Storybook names such a story as text, a new or edited one holds the status back, because Design-Kit cannot check it.
- A file that only `import.meta.glob`, `Astro.glob`, an alias in the Vite config or a build script names.
- A component that a plugin imports by its tag alone, such as with `unplugin-vue-components` or Nuxt.
- The source of a file in `public` that a build writes and Git ignores.
- A Git ignore rule that changes in which files Tailwind looks for classes.
- The source of a generated file outside a package, when an alias in `tsconfig.json` has the name of that package and leads to the file. A switch of the alias counts.

A story that is a Git link counts with the file behind it. Nobody can approve a change of it, so put the story there as a file. A change in `.storybook` counts for every component. The `manager` files and `.lock` files there are an exception, because no preview shows them. They count only for the components that import them, and for every component when another file in `.storybook` does.

A picture or another file in a public folder counts for each component that has its address as text, such as `src="/images/logo.png"`. The files that a component uses count here too. When code adds a part of the address, every file that fits the rest counts: each one in `icons` for `/icons/${name}.svg`, and each `helmet.png` for `${BASE}/helmet.png`. An address such as `/${name}.png` fits too many files, so it counts none. The public folders are `public` in the app, and those that `publicDir` in the Vite config or `staticDirs` in `.storybook/main` names as text. A link in Git to another folder of the repository counts as that folder. An address that starts with `./` or `../` counts when no file is there beside the component. In a file of a public folder, it leads from the folder of that file. The check reads the text and runs no code, so an address in a comment counts too.

The check reads `.vue`, `.svelte` and `.astro` files without their compilers. Nobody can approve a component while one of its files has a block in a language that the check cannot read, such as Pug or Stylus, or takes a Vue template from another file with `<template src>`. The reason names the file and says what to change. A path with an alias in a Vue template, such as `src="@/logo.png"`, counts like an import. When nothing in Git says where the alias leads, as in Nuxt, every file of the app counts.

When a component imports a file that another package of the repository builds, every file of that package counts, unless [`review.packageSources`](#built-files-of-a-package) names its source. The README, change log, license and tests of a package without that setting count only when another file that counts names them, or when an alias leads to [another built file](#built-files-of-a-package). So any other edit in that package asks for a new review of each component that uses its built files.

#### Built files of a package

When the theme or `.storybook` imports a built file, that package counts for every component. The words in it can also match the classes of many rules in your theme, and then an edit of one rule opens more components than the ones that use it. Two changes in the repository prevent both. Track a generated style sheet in Git, so that Design-Kit reads the sheet itself. Take constants that `.storybook` needs from a file that Git has, and not from the built package.

To have only the source of a built file count, name it in `review.packageSources` in the `design-kit.json` of the app:

```json
{
  "review": {
    "packageSources": {
      "@acme/ui": {
        "dist/*.js": "src/*",
        "dist/theme.css": ["scripts/theme.ts", "tokens"],
        "src/icons/generated/*": "scripts/icons.ts"
      }
    }
  }
}
```

- The first key is the name of a package of the repository. Every path below it starts at the folder of that package and stays in it.
- The left side is a file that a build writes and that Git does not have. The right side is a file, a folder, or a list of both. A `*` stands for the same text on both sides. A folder counts with every file in it. The extension of a script can be left out, so `src/*` finds `src/button.ts` and `src/button.tsx` for `dist/button.js`. Then a folder `src/button` counts too.
- An entry without a `*` wins. Then the one with the longest text before the `*` wins, and then the longest one.
- An import of a name from the index file of the package counts the file that has the name, as in [an index file of the app](#what-opens-an-approved-item-again). The build also loads the files of the other exports, and an edit there opens nothing. Without an entry, every file of the package counts.
- When a source imports a file that another script generates, add an entry for that file too, as for the icons above.
- As soon as a package has one entry, everything in it counts, also its README, in three cases: a built file has no entry, a source is not there, or a source is a Git link or behind one. The summary names each such source, and the first built file of a package that has no entry. It also says when no package of the repository has the name in the setting. Everything also counts when an alias in `tsconfig.json` leads an import of the package to another built file in it, with or without an entry. For an alias with several places, this holds for each place before the first file that Git has, except for a `.d.ts` file. A path with an extension finds only that file, so `src/theme.ts` does not find `src/theme.tsx`.
- The build config of the package, its `tsconfig.json` and other scripts of its build do not count for a file with an entry. When such a file changes what the component looks like, add it to the list.
- The check takes the setting from the merge base, for both commits. A pull request that changes the setting is still checked with the old one, and a note says so.
- The studio does not use the setting. An approval file counts the built files as they are on disk.

#### Stacked pull requests and approval files

The check compares a pull request with the default branch, also when it targets another branch. So the upper pull request of a stack lists the components of the lower ones too, until those are merged. Nobody has to review them twice: an approval in a lower pull request counts in the upper one too, when the component has the same review hash there. The review page lists such a component under "Approved below in the stack", with the person and the pull request. A published page shows a new approval from below only after the next build of the upper pull request. The status and the summary have it at once. A status belongs to a commit, and anyone with write access can give a pull request another target afterward. With the target as the base, an old status would then pass a change that nobody has reviewed.

These rules hold for approvals from below:

- The lower pull request is open, and its branch is the target of the upper one, or of another one between them. Branches of forks do not count. With more than 20 pull requests below, none of them counts.
- The person has write access, and is the author of neither the upper nor that lower pull request. With `review.authorCanApprove`, the author counts too.
- While anyone with write access asks for a change to the component in a pull request below, no approval from below counts for it. While a review there is edited, damaged or from a newer version of Design-Kit, none counts for any component. An approval in the upper pull request itself still counts. The summary and the review page then name the person who asks for the change below.
- When a comment starts the check of a lower pull request, it also starts the check of those above it, up to 20 levels and 200 pull requests. When GitHub does not list them in four tries, the run shows an error, and a success above can be wrong until a daily run looks at that pull request. To check one sooner, run `design-review.yml` by hand with its number. Merging or closing a lower one starts no check. A daily run then checks the upper ones again, within its limit of 200 pull requests.
- After a merge of the lower pull request with "Squash and merge", rebase the upper one on the default branch, or merge the default branch into it. Otherwise the merge base stays the old one, and the upper one still lists the components of the lower one.
- With `--host local`, the lower branches are those that are part of the current one, have a local review and are not in the default branch.

A design review of a pull request and [the approval files of the studio](#review-and-approve) are two records, and neither one counts for the other. An approval file is about the component as it is on disk. A comment is about the change. So the check can pass while `doctor --strict` still reports `approvals.outdated`.

Approve in the studio changes the status tag of the component's story, for example `proposed` to `agreed`. The check ignores that change, so a pull request with only approval files and status tags needs no review, and an approval in the pull request stays valid. A note names each story where only the tag changed, because anyone can write `agreed` by hand. These changes still need a review:

- another edit in the same story file, or a tag other than `open`, `proposed` and `agreed`
- a status tag of one story and not of its meta, or of a docs page
- a status tag that code puts together, or in a meta that spreads another object
- a status tag that code can show, because the story reads `tags`, or uses its whole context or its whole meta, as in `context.tags` or `JSON.stringify(context)`
- a status tag of a story with an import whose files read `tags`, such as the one of a decorator. An import that the story uses only as an element, or in `component`, `args`, `argTypes` or `parameters`, does not count, because it cannot get Storybook's context. Code for the docs page in `parameters.docs` does count
- a status tag of a story that other code of the component imports, when any of its files reads `tags`. A component with a property `tags` is enough there

The second point also holds for the imports of `.storybook`, and there it opens every component. The check does not notice an imported decorator that shows its whole context without the word `tags`, a docs page that hands a story to a component that shows its tags, or a `play` function that writes its whole context into the page. In these cases only what depends on the tag can differ from what someone approved.

#### How strong the check is

The check prevents mistakes of people whom you trust. It does not stop a person with write access who wants to get around it:

- Such a person can set any status by hand, and so can another workflow of the repository.
- The name of a required check says nothing about who set it. A workflow that a pull request changes can report a job with the name "Design review". GitHub asks for both while the status of the trusted job exists. Before the first run of the trusted workflow, that job alone is enough for the rule. So look at that run, and at each change to `.github/workflows/`, before you merge a pull request. This holds for forks too. A separate GitHub App for the status would close this, and it is not in this version.
- GitHub keeps a status for a commit, and not for a pull request. So while two open pull requests have the same newest commit, neither one passes and neither one gets a preview. Close all but one, which starts the check for the one that stays. For its preview, run the workflow "Design build" again.

On a private repository, GitHub needs a paid plan for required checks. A required check that never ran blocks the merge on GitHub. On GitLab a missing status does not block, and nobody has tested the GitLab part. The workflows are for GitHub only.

#### The record of a review

One comment holds the whole design review of one person. It can start with any text, and has one fenced block with the language `json`:

```json
{
  "designKitReview": 1,
  "head": "0f3c1d2b4a5968778695a4b3c2d1e0f123456789",
  "items": [
    {
      "story": "apps/web/src/ui/button.stories.tsx",
      "verdict": "approved",
      "hash": "75f5546571ecbd35f138ff0545d00a45e309bd42235e7e7d8cc41cd4b5feb22f"
    },
    {
      "story": "apps/web/src/ui/card.stories.tsx",
      "verdict": "changes",
      "comments": [
        {
          "text": "The border is too light.",
          "variation": "outline/phone/dark"
        }
      ]
    }
  ]
}
```

- `story` is the path of the story or MDX file from the root of the repository. Each one can be there once.
- `verdict` is `approved` with the review hash that the gate prints, or `changes`. `comments` and `variation` are optional.
- `head` is the commit that the person looked at. It is optional and only shown, because the hash decides.
- Other keys are ignored. A block in a quote or inside another block is no review.

#### Which reviews count

1. Only people with write access count, and no bots. On this computer, everyone counts.
2. The newest review of a person replaces their older ones, so each review has to be complete. A normal comment replaces nothing.
3. The approval of the author does not count, but their request for a change does. When one person maintains the repository alone, set `review.authorCanApprove` to `true` in `design-kit.json` on the default branch. The value in the pull request changes nothing. A local change has no known author, so this rule does not apply to it.
4. A component needs one approval with its current review hash. When its files change, it needs a new one. In a stack, [an approval of a lower pull request](#stacked-pull-requests-and-approval-files) with the same hash is enough.
5. A request for a change holds its component back, also after new commits and when someone else approves. It ends when that person posts a new review without it, or when the comment is deleted. An edit that removes the whole review from a comment has the same effect as deleting it. A request for a component that the change does not touch holds nothing back, and becomes a note.
6. When the newest review of a person is edited, damaged or of another version, it approves nothing and nothing passes. A request for a change could be in it.
7. A component that Design-Kit cannot check waits, and nobody can approve it.
8. Without a changed component, the gate passes at once. A removed component needs no approval. A page whose file is still there counts as removed only when `stories` in the Storybook config names its paths as text.

| Message                                                               | What to do                                                                                                                                                                                                                                    |
| :-------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No component changed. / 3 components reviewed.                        | Nothing. The design review passed                                                                                                                                                                                                             |
| 2 of 3 components wait for a design review.                           | Someone with write access reviews them                                                                                                                                                                                                        |
| ada approved another version.                                         | The files changed after that approval. Review the component again                                                                                                                                                                             |
| ada is the author, so their own approval does not count.              | Ask another person with write access                                                                                                                                                                                                          |
| card needs a change, says ada.                                        | Make the change. Then ada posts a new review                                                                                                                                                                                                  |
| ada has to post the review again or delete it, because it was edited. | Post the same review as a new comment, or delete the edited one. The same holds for a damaged review                                                                                                                                          |
| Design-Kit cannot check card.                                         | Read the reasons. A missing package needs an install, unless the default branch has it only as an optional one with a plain version range, so not with `catalog:`. Merge a new package or version first, and the component that uses it later |

These diagnostics are errors of the command itself:

| ID                                           | Meaning                                                                                                                          |
| :------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------- |
| `config.invalid`                             | `design-kit.json` in the folder or in the last commit is missing or has a mistake                                                |
| `gate.no-repository`                         | The app is in no Git repository                                                                                                  |
| `gate.no-change`                             | Git finds no commit, no default branch, or no commit that both share                                                             |
| `gate.no-record`, `gate.file-unreadable`     | The file for `--add` has no review, or nobody can read it                                                                        |
| `gate.record-damaged`, `gate.record-version` | The review in that file has a mistake or another version, so the command did not save it                                         |
| `gate.uncommitted`                           | A warning. Some files are not committed, and the gate did not count them                                                         |
| `gate.no-app`                                | No folder on the default branch has a `design-kit.json`                                                                          |
| `gate.no-token`                              | Only on GitHub. The variable `GITHUB_TOKEN` is not set                                                                           |
| `gate.host-failed`                           | Only on GitHub. A request to GitHub failed, so the run set no result                                                             |
| `gate.no-summary`                            | A warning. The status is set, and the page of the run has no summary                                                             |
| `gate.failed`                                | Another error, such as a damaged file in `.design-kit/reviews/`, or a wrong commit in the folder of `--head-dir` or `--base-dir` |

### Bundle a pull request

`design-kit bundle` writes the review of an app as static files, so a web page can show a pull request without a server:

```sh
npx --no -- design-kit bundle --out review-bundle --head <commit> --base <commit>
```

The folder gets a full build of Storybook in `storybook/`, and `review.json` with the items, their files and props, the designs, and the preview sizes. It works from any subfolder of a site. When `bundle` cannot read a part of the app, it leaves that part out and reports it as `bundle.incomplete`. The warning `bundle.file-too-large` names a file over 100 MiB, because `design-kit publish` refuses a bundle with one.

- `--page-origin <origin>` names the one origin whose page can use Inspect in the previews, such as `https://review.example.com`. Without it, that is the origin of the bundle. The page must not have the referrer policy `no-referrer`.
- `--story-tests <report>` adds the results of the story tests. The report comes from `vitest run --project storybook --reporter=json --outputFile=<report>`.
- `--head` and `--base` take full commit ids. The command does not compare them with Git.

The previews run the code of the pull request, and `review.json` can say anything. Put bundles on an origin without cookies or logins. If your own page with a login shows them, give them another origin and name your page with `--page-origin`. Never let a bundle decide whether a pull request can merge. A page that shows the previews can also change props through Storybook's own messages, which every built Storybook takes from any origin.

A build is a production build of React, so Inspect names the element, its text and its path, but not the component or the line of the source. A normal `storybook build` stays as it is.

#### The output folder

`bundle` and `review-page` replace the folder for `--out` as a whole, when the new output is complete. They refuse a folder with files or empty folders that they did not write, and one where someone changed a file since.

- The old output stays next to the new one, in a folder such as `.review-bundle.old-1f0c9a52d37be846`, because a program can still save into a file that it has open. The end of its name is a code of its content. The next run looks at the content before it moves that folder and again after that, and then deletes it. When the content does not fit the name, the command keeps the folder and names it in a warning. A program that still has a file of it open can write to it between the last look and the deletion, and then that text is lost. So close the files of an old output before you run the command again.
- The new folder has the permissions of the old one. The files in it are new and have the usual permissions. The message about the old output says when a file had other permissions there. It compares only the files that both outputs have.
- A run works in a folder such as `.design-kit-1f0c9a52-…` next to the output. Ctrl+C deletes that folder with everything in it. When something kills a run, the folder stays. The next run with the same `--out` deletes nothing in it, and names it in a warning until you delete it. When the killed run had moved the old output away, the next run puts it back first. When the run may still be at work, for example on another computer, the next run only names the folder.
- The folder cannot be a mount point, such as a volume of a container, because the system does not move one. Pass a folder inside it.

The IDs start with the name of the command, such as `bundle.old-output`:

| ID                     | Meaning                                                                                                              |
| :--------------------- | :------------------------------------------------------------------------------------------------------------------- |
| `*.folder-not-empty`   | An error. The folder has something that the command did not write, or that someone changed                           |
| `*.out-is-mount-point` | An error. The folder is a mount point                                                                                |
| `*.old-output`         | The message names the folder that has the old output now                                                             |
| `*.output-restored`    | A killed run had moved the output away, and it is back                                                               |
| `*.old-output-changed` | A warning. A folder has a name like that of an old output and other content than its name says. The command keeps it |
| `*.stopped-run`        | A warning. A run was stopped, or may still be at work, and the message names the folder with its files               |

#### Images before and after

With the bundle of the merge base, the command also takes images of the changed components:

```sh
npx --no -- design-kit bundle --out review-bundle --head <commit> --base <commit> --images --base-bundle base-bundle
```

Run `design-kit bundle --out base-bundle --head <commit>` in a checkout of the merge base first. The images go to `images/`, and `images.json` says which story each one shows and whether the two differ.

- The command uses the package `playwright` and the Chromium of your app. Without them, the bundle has no images.
- A component gets images when one of its files changed, or a file in `public` that it names by its address. A change only in `.storybook` or in a package gives none.
- It takes at most 20 pairs, one for each story and theme, at the desktop size. Each component gets one pair before any gets a second. Components that changed themselves come first, then those that use a changed one, then new ones. A new story has only an image after.
- It stops a story after 20 seconds, and the whole work after 5 minutes. A story that fails does not stop the others.
- Animations are off, the clock stands still, and a story reaches no other site.
- Two images count as the same when fewer than 10 of their pixels differ. A pixel whose red, green, blue and opacity each differ by at most 3 of 255 does not count.

The images only help a person to look. They change no result of the design review. A problem with them is a warning, and the exit code stays 0:

| ID                         | Meaning                                                                      |
| :------------------------- | :--------------------------------------------------------------------------- |
| `bundle.no-images`         | The bundle has no images. The message says why                               |
| `bundle.images-incomplete` | Some stories failed or were over the limit                                   |
| `bundle.folders-overlap`   | An error. One of the folders `--base-bundle` and `--out` is inside the other |

### Review page of a pull request

`design-kit review-page` puts a static page together, on which a person reviews the changed components of a pull request. To try it with the last commit of an app at the root of its repository:

```sh
npx --no -- design-kit gate --host local --out ../gate.json
npx --no -- design-kit bundle --out ../bundles/root --head "$(git rev-parse HEAD)"
npx --no -- design-kit review-page --gate ../gate.json --bundle ../bundles --out ../review-page
npx http-server ../review-page --cors -a 127.0.0.1 -c-1
```

The first command exits with 1 while components wait for a review, and it still writes the file.

- `--gate <file>` is the `gate.json` that `design-kit gate` writes. It names the changed components and their review hashes.
- `--bundle <folder>` has the output of `design-kit bundle` for each app. The name of a subfolder is `root` for an app at the root of the repository, and otherwise the path of the app with `--` for each slash, such as `apps--web`. An app without a bundle gets no previews, and the others still work.
- `--out <folder>` gets the page. The rules for [the output folder](#the-output-folder) hold for it too.

You can build a bundle again with `design-kit bundle` while the command copies it. When the files change during the copy, the command copies them again, so the page has the files of one build. A build that ends after the copy is not in the page. When an app has no bundle yet and `design-kit bundle` is at work on it on the same computer, the command waits until that run has ended. It does not see a run on another computer or in another container. Windows does not say when a process began, so there the command can wait for the folder of a run that was stopped long ago, for at most 10 minutes.

The command also writes `shown.json`, with a digest of the Storybook files that it copied for each app. The page uses it to tell whether a comment on an element belongs to the previews on screen.

![The Design step with the list of changed components, the preview of an event card, and a comment on one of its elements](docs/review-page.png)

The page works from any subfolder of a site. It has three steps:

1. **Design.** Changed and new components come first. A component that uses the code of a changed one counts as changed too, and the page names the one that it uses. An edit of only the stories of a component seldom changes another one. It can when another file imports them, or when a name in them, such as a class or an animation, is also in the theme. A component with an approval from [a lower pull request of the stack](#stacked-pull-requests-and-approval-files) has a group of its own and does not wait for you. You open each story in the sizes and themes of the app, approve the component, or write what has to change. A comment can name an element that you pick in the preview.
2. **Code.** This step shows the changed files of each component, and the files that belong to none. On GitHub, each line number links to that line of the pull request, where you can comment on it.
3. **Finish.** The page lists every component that you approve or want changed, and writes the text of your review. You post it as a new comment on the pull request. An edited comment does not count, so post a new one to change your mind.

Your newest review replaces the older one completely. To keep what the older one says, paste it in the last step, or let the page look for it on GitHub. The page asks GitHub only when you press that button, without a token, so it works for public repositories.

When the bundle has [images before and after](#images-before-and-after), the Design step shows them below the live preview, for the story and the theme that you chose. The page says when they are missing or failed, and shows none when their base is another commit than the one that the check compared with. The code of the pull request made the images and the result of the comparison, so look at the live preview before you approve.

You can approve a component only when the previews show the newest commit of the pull request, and after at least one of its stories has rendered on the page. Until the next build is ready, you can still ask for a change. The path below the name is what you approve, and the preview is only what the build of the pull request says that it is.

The page looks for a newer version after each preview has rendered and when you press Approve. A second build of the same commit counts as a newer version too. When it finds one, you cannot approve anything or copy your review until you load the page again. Your comments, your drafts, and your approvals of components that did not change again stay in the tab.

A comment about an element has an outline in the preview. The page draws it only in the version of the previews in which you picked the element. Other built files, another size of a device and other color schemes make another version, because the same place can then hold another element. A new commit with the same previews keeps the outlines. An added comment keeps its text in every version, and the text names the element. A draft keeps its text too. In another version you can add it after you pick the element again, or after you press "Not about an element". The same holds on an open page that finds a newer version. `review-page` and `publish` write a digest of the built files that they copied into `shown.json` next to the page. Without that file the page draws no outlines.

A comment that you have not added yet keeps its story, size, theme and element while you look at another one.

| Message                                                       | What to do                                                                                                                   |
| :------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------- |
| The previews show the commit 0f3c1d2b.                        | Wait for the build of the newest commit, then reload the page                                                                |
| There are no previews of this app yet.                        | Look at the build of the pull request. It may still run, or have failed                                                      |
| Design-Kit cannot check this component.                       | Read the reasons on the page. Nobody can approve the component before they are gone                                          |
| The preview did not start.                                    | Let the web server send the header `Access-Control-Allow-Origin: *` with every file, without a login. GitHub Pages does that |
| The build has no preview of this component.                   | Give the component a story that the build can render                                                                         |
| The story reported an error.                                  | Look at another story of the component, or ask for a change                                                                  |
| The preview shows another story.                              | Look at another story of the component, or ask for a change                                                                  |
| There is a newer version of this review.                      | Press "Load the page again"                                                                                                  |
| The page could not find out whether there is a newer version. | Press Approve again when the server of the page answers                                                                      |

The previews run the code of the pull request, so each one runs in a frame with `sandbox="allow-scripts allow-forms"`. The browser then gives it an origin of its own. It cannot read or press anything on the page, and cannot read the page's storage or cookies. An address from the root, such as `/logo.png`, leads to the files of the preview, also in an inline style and in a script tag of `preview-head.html`. An address that a story fetches does not. When an image or another file that a story adds does not load, the page names it. It does not name a script from `preview-head.html`, or an image or a font that only CSS loads. In a bundle, `localStorage`, `sessionStorage` and `document.cookie` are empty in such a frame when it opens, and the two storages keep their entries only until it closes. A preview can still show a wrong picture, or send requests to other sites. So read the code too, and check the list in the last step before you post it. The page takes no token. It keeps your marks and drafts only in the tab. Do not put it on an origin where people log in to something else, because someone can also open the preview files directly. A site behind a login with a cookie shows the page and empty previews, because the browser sends no cookie from such a frame.

These diagnostics are errors and warnings of the command itself:

| ID                            | Meaning                                                                                                                                     |
| :---------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `review-page.gate-invalid`    | Nobody can read the file for `--gate`, or it is damaged or from a newer version                                                             |
| `review-page.folders-overlap` | One of the folders for `--bundle` and `--out` is inside the other                                                                           |
| `review-page.bundle-changing` | The bundle of an app changed each of the four times that the command copied it. Run it again after the build                                |
| `review-page.bundle-changed`  | A warning. The bundle of an app does not fit its `review.json`, so something changed it after the build. The page has the files as they are |
| `review-page.stopped`         | A stop signal, such as Ctrl+C, ended the command, so there is no new page                                                                   |
| `review-page.no-bundle`       | A warning. An app has no bundle, so the page shows no previews of it                                                                        |
| `review-page.bundle-refused`  | A warning. The bundle of an app lacks a file, has a link, or has a `review.json` that is too large, so it is left out                       |
| `review-page.images-refused`  | A warning. An image or `images.json` is wrong, so it is left out                                                                            |

### Publish a design review

`design-kit publish` puts the review page, `gate.json` and the bundles of a pull request into the folder of a static site:

```sh
npx --no -- design-kit publish --site site --pull 12 --gate gate.json --bundle bundle
```

It writes `site/pr/12/` and replaces that folder as a whole. `--bundle` has one folder for each app in `gate.json`, with the id of the app as its name. `--page <folder>` names another built review page than the one in the package.

The code of the pull request wrote the bundle, so the command checks all of it before it copies a file:

- It refuses the whole bundle for a link, a special file, a name with a control character, a quote, a colon or a backslash, more than 5,000 files or 150 MB, a file over 100 MiB, which GitHub does not take, a wrong `review.json`, or a bundle of another commit than the one in `gate.json`.
- It leaves out other files and names them: a folder that is no app in `gate.json`, a hidden name such as `.assetsignore` or `.git`, and a file with an ending that Design-Kit does not know.
- It leaves out an image that is no complete PNG file, is a link, has more than 2 MB or more than 4,000 by 10,000 pixels, or is not in `images.json`. A wrong `images.json`, or one that compares other commits than `gate.json`, leaves out all images of the app.
- It stops before the site has more than 900 MB, and names the largest pull requests.

`--artifact <file>` takes the zip file of a GitHub artifact in the place of `--bundle`, and checks every entry before it unpacks one.

Remove the folders of closed pull requests with the numbers of those that are open:

```sh
npx --no -- design-kit publish --site site --sweep --open 12,15
```

An empty list removes nothing and exits with 2. When no pull request is open, pass `--open none`.

#### Without GitHub Pages

A page on GitHub Pages is usually public, also the one of a private repository. You can open the review page on your own computer instead. The two workflows store what it needs for 7 days: the run of "Design build" has the artifact `design-build`, and the run of "Design review" after it has `gate-<number>`.

```sh
gh run download <run of Design review> --name gate-12 --dir review
gh run download <run of Design build> --name design-build --dir review/bundle
npx --no -- design-kit publish --site review/site --pull 12 --gate review/gate.json --bundle review/bundle
npx http-server review/site/pr/12 --cors -a 127.0.0.1 -c-1
```

Both runs have to be for the newest commit of the pull request, or `publish` refuses the build. A review that you post does not change the stored result.

#### As a trusted job on GitHub

The job "publish" in `design-review.yml` does this after each build. It is off until you turn it on:

1. Open Settings, Secrets and variables, Actions, Variables. Add the variable `DESIGN_REVIEW_PAGES` with the address that the site will have, such as `https://owner.github.io/name`.
2. Push to a pull request. The job then makes the branch `design-review-pages`. While GitHub Pages is off, this job and the daily run may fail with `publish.build-not-requested`.
3. Open Settings, Pages. Choose "Deploy from a branch", with that branch and its root folder. When the job failed, run it again.

The job owns the branch `design-review-pages` and replaces its history at each publish. Do not keep anything else there.

The page of a pull request is at `<address>/pr/<number>/`, and the status links to it. The link works as soon as GitHub has built the site, some minutes after the build of the previews.

Nobody has run this job on GitHub yet. To remove the preview of an open pull request, run the workflow by hand from the Actions tab with its number and "Remove the published preview". A closed pull request loses its preview on its own, and a daily run removes what is left.

With `--host github`, the command changes the branch `design-review-pages`, which GitHub Pages can show. It reads the token from `GITHUB_TOKEN`, which needs `contents: write`, `pull-requests: read` and `pages: write`. It never runs code of the pull request.

```sh
npx --no -- design-kit publish --host github --repository owner/name --run-head <commit> --gate gate.json --artifact bundle.zip
npx --no -- design-kit publish --host github --repository owner/name --sweep
```

- `--run-head` is the commit of the build, from the event of the workflow. The command publishes only when GitHub names an open pull request with the number in `gate.json` and this commit as its newest one. Otherwise it says why and exits with 0.
- Each run also removes the folder of every pull request that GitHub calls closed. `--sweep` does only that. `--sweep --remove 12` also removes the preview of pull request 12 while it is open, and its next build publishes it again.
- Each push replaces the branch with one commit without a parent. The settings file `CNAME` of GitHub Pages stays. When another job pushes first, the command starts again from the new branch, at most three times.
- After a push, it asks GitHub to build the site. When GitHub refuses, the command exits with 1 and `publish.build-not-requested`. Run it again with the same files, and it asks again. `--sweep` asks each time when the branch exists.

A preview is public as soon as the job ends, also for a fork whose code nobody has read. All previews and pages share one origin, so a script in one preview can read and change the pages of the others. Never put a token or a login into a page there.

| ID                                                               | Meaning                                                                        |
| :--------------------------------------------------------------- | :----------------------------------------------------------------------------- |
| `publish.bundle-refused`                                         | The bundle has something that Design-Kit does not publish                      |
| `publish.wrong-pull`, `publish.wrong-head`                       | The files are for another pull request or commit                               |
| `publish.gate-invalid`, `publish.page-invalid`                   | `gate.json` or the review page is missing or damaged                           |
| `publish.site-invalid`                                           | The folder or the branch of the site has something that Design-Kit cannot keep |
| `publish.site-full`                                              | The site would have more than 900 MB                                           |
| `publish.no-token`, `publish.host-failed`, `publish.push-failed` | The token is missing, or GitHub or Git failed                                  |
| `publish.no-bundle`, `publish.unknown-pull`                      | Warnings. An app has no bundle, or GitHub does not know the number of a folder |
| `publish.build-not-requested`                                    | The files are on the branch, and GitHub took no request for a build            |

### After a killed command

If something kills Approve, `promote`, or `add`, some files can be half changed. `design-kit doctor` reports this as `recovery.open`. The next `review`, `bundle`, `promote`, or `add` restores the files before it does anything else, and names them in `recovery.restored`. Approve in a running studio also restores the files of a killed command.

While another command changes files, `review`, `bundle`, `promote`, `add` and Approve wait up to 2 seconds and then stop with `files.busy`. An open studio keeps its last review meanwhile, and takes no marks or checks until that command ends.

A file that someone else edited in the meantime stays as it is, and a file that someone deleted after Design-Kit changed it stays deleted. Only `design-kit.json` comes back, because no command works without it. The command reports it as `recovery.file-kept`, and its original stays in `.design-kit/recovery`. If a program saves a file that it had open before Design-Kit changed it, the command stops and the file keeps that edit. If the path has another edit too, the message names the file with the first one. When a file cannot be restored, the command stops with `recovery.failed`.

## ESLint options

Outside the `ui` and draft folders, the preset rejects arbitrary Tailwind values such as `w-[400px]`, `bg-[#123456]`, and `text-[15px]`. By default it accepts these layout values:

| Utilities                                                    | Accepted values                                                                | Example                       |
| :----------------------------------------------------------- | :----------------------------------------------------------------------------- | :---------------------------- |
| Grid tracks and `aspect`                                     | Any                                                                            | `grid-cols-[13rem_1fr]`       |
| Width, height, `size`, and `basis`                           | `%`, `ch`, viewport and container units, `calc()`, `clamp()`, `min()`, `max()` | `max-w-[60ch]`                |
| Inset, translate, padding, margin, `gap`, and scroll spacing | `%`, viewport and container units, `calc()`, `clamp()`, `min()`, `max()`       | `scroll-mt-[calc(1rem+91px)]` |

The rule matches text and does not parse CSS. It accepts a fixed length inside a function, such as `w-[calc(400px)]`, or before a percentage, such as `p-[13px_5%]`.

The preset also rejects an arbitrary value after a slash, such as `bg-black/[31%]` and `text-sm/[17px]`. The default list accepts none of these. The rule `design-kit/no-arbitrary-modifiers` reports them, and `shadcn/no-arbitrary-values` reports the other values.

`arbitraryValuesAllow` replaces the default list for both rules. Pass `[]` to reject arbitrary values in brackets, such as `w-[15%]`, and arbitrary slash modifiers, such as `bg-black/[31%]` and `text-sm/[17px]`. The preset still accepts the Tailwind CSS v4 shorthand for custom properties, such as `p-(--space-section)` and `opacity-(--dim)`, because it refers to a CSS variable and does not hardcode a value.

To add an entry, spread the default list:

```js
// eslint.config.js
import designKit, {
  DEFAULT_ARBITRARY_VALUES_ALLOW,
} from "@devdogsuga/design-kit/eslint";

export default [
  ...designKit({
    rootDir: import.meta.dirname,
    arbitraryValuesAllow: [
      ...DEFAULT_ARBITRARY_VALUES_ALLOW,
      "indent-[calc(*)]",
    ],
  }),
];
```

In an entry, `*` matches one or more characters. An entry also matches the class with a variant or a leading `-`.

## Storybook options

`createStorybookMain()` accepts `disableTelemetry: true`, which stops Storybook from sending usage data.

Storybook takes its plugins and CSS options from your Vite config. A package of components without a `vite.config.ts` needs one with the plugin of Tailwind CSS. Without it, stories have no styles in the studio, although the story tests load Tailwind CSS by themselves. The story tests do not read the CSS options, so pass the same `css` to their project: `{ ...createStorybookTestProject({ ... }), css: { ... } }`. `doctor` warns about both cases, unless only running the config would show them.

`createStorybookPreview()` accepts `docsBackground` (for example `"#101010"`) to set the docs preview canvas color (`appContentBg`) while keeping your light or dark docs base theme.

The `ScaleSpecimens` and `ContrastMatrix` blocks accept a `fontFamily` prop.

In a vinext app, `createStorybookMain()` removes the vinext plugins and lets Vite resolve the `paths` of `tsconfig.json`, unless your Vite config sets `resolve.tsconfigPaths`. Storybook's dev server cannot load the real `next/link` and `next/navigation` modules. The package has a stub for each one: `@devdogsuga/design-kit/storybook/next-link` and `@devdogsuga/design-kit/storybook/next-navigation`. `createNextStorybookAliases()` returns the aliases for both:

```ts
// .storybook/main.ts
import {
  createNextStorybookAliases,
  createStorybookMain,
} from "@devdogsuga/design-kit/storybook";

export default createStorybookMain({
  alias: createNextStorybookAliases(),
  disableTelemetry: true,
});
```

`createStorybookMain()` also loads the addon `@devdogsuga/design-kit/storybook/preset`, which `design-kit review` and `design-kit bundle` need. It does nothing in your own Storybook and in story tests. When your `main.ts` calls only `createStorybookViteConfig()`, add the addon yourself:

```ts
// .storybook/main.ts
addons: ["@devdogsuga/design-kit/storybook/preset"],
```

Without that line `design-kit review` stops with `review.addon-missing`, and `doctor` reports `storybook.addon`.

Pass the same aliases to `createStorybookTestProject()` in the Vitest config, so the story tests use the stubs too.

`createStorybookTestProject()` also accepts `launchArgs` for Chromium, `contextOptions` for Playwright's `browser.newContext()`, and `optimizeDeps` to pre-bundle extra packages alongside installed shadcn component packages. When `launchArgs` includes `--force-device-scale-factor=1.25` and `contextOptions` does not set `viewport`, `deviceScaleFactor`, or `isMobile`, the helper sets `viewport: null` on Vitest 4 and `deviceScaleFactor: 1.25` on Vitest 5 so the scale applies in both versions.

## Prototype comparison and annotations

`PrototypeCanvas` and the option `annotations` are deprecated since 0.5.0. Use the [review studio](#review-studio) instead: write the stories of each variant, list the variants in [`design-review.json`](#designs-to-choose-from), and comment on them there. Both keep working in 0.5.x. Storybook prints one warning for each when it starts in development and the app uses it, and `design-kit doctor` names the files.

Use these tools to compare design directions before the tokens and base components are settled.

`<PrototypeCanvas />` shows variants side by side, each in an `<iframe>` at a mobile and a desktop width. Give each variant its own development route on the same origin, and mount the canvas on another one:

```tsx
import { PrototypeCanvas } from "@devdogsuga/design-kit/prototype";

export function EventListPrototypes() {
  return (
    <PrototypeCanvas
      variants={[
        {
          id: "a",
          label: "Agenda",
          src: "/prototypes/event-list/a",
          axes: { layout: "grouped by day", density: "compact" },
        },
        {
          id: "b",
          label: "Cards",
          src: "/prototypes/event-list/b",
          axes: { layout: "card grid", density: "roomy" },
        },
      ]}
    />
  );
}
```

If the app has the optional peer dependency `agentation`, version 3.1.0 or later, a reviewer can place pins on every variant and send them as one batch. The canvas groups the pins by variant and viewport, passes them to `onBatchSubmit`, and copies them as Markdown. If `onBatchSubmit` fails, or if there is no `onBatchSubmit` and the copy fails, Agentation keeps the pins, and the Copy last batch button can copy them again. A Vite production build leaves Agentation out. Register the prototype routes only in development, so the canvas adds nothing to the production bundle either.

To annotate stories, pass `annotations: true` to the preview factory:

```ts
// .storybook/preview.ts
import { createStorybookPreview } from "@devdogsuga/design-kit/storybook";

export default createStorybookPreview({ annotations: true });
```

The Agentation toolbar loads only in Storybook's dev server, and only in the canvas view of a story. It needs the `agentation` package too. Each story keeps its own pins.

The `design-prototype` agent skill describes the whole process: build variants as stories, compare them in the studio, combine the parts that the reviewer keeps, and move the result into Design-Kit. `init` installs shims for both `design-system` and `design-prototype` by default (pass `--no-skills` to skip them). To install `design-prototype` separately in another repo, run:

```sh
npx skills add DevDogsUGA/Design-Kit --skill design-prototype
```

To print it from the installed package instead, run `npx --no -- design-kit skill prototype`. Without a name, `design-kit skill` prints the `design-system` skill.

## Upgrade from 0.4

Install the new version, then run `npx --no -- design-kit update`. It says when the Design-Kit text in `AGENTS.md` is from an older version, when the script `review` is missing in `package.json`, and when `.design-kit` is not in `.gitignore`. It changes none of them, and names the `init` command that does. `init` also adds the update check to the `prepare` script, unless that script already contains `design-kit update` or you pass `--no-prepare`. These parts of the public API are new in 0.5.0:

- The commands `design-kit review` and `design-kit mcp`, and the script `review` that `init` adds.
- The folder `design-approvals/`, the optional file `design-review.json` with `design-review.schema.json`, and the local folder `.design-kit/`.
- The keys `review.breakpoints` and `review.pages` in `design-kit.json`.
- The variables `DESIGN_KIT_WEBHOOK_URL` and `DESIGN_KIT_WEBHOOK_SECRET`.
- The checks of `doctor` in [Check the setup](#check-the-setup). An app that uses a deprecated option now gets a warning, which fails `doctor --strict`.
- A killed `promote` or `add` no longer leaves files half changed. See [After a killed command](#after-a-killed-command) for its new diagnostics.

## Development

You need Node, pnpm, and git. No account or token is required.

```sh
pnpm install
pnpm build && pnpm lint && pnpm typecheck && pnpm test
```

`pnpm fixture <name> <script>` tests the packed tarball in a real app. It copies `fixtures/<name>` to a temporary folder, installs the tarball with that app's package manager, and runs one of its scripts:

```sh
pnpm fixture vite-tanstack build
pnpm fixture vinext-cloudflare test
```

If a step fails, the command prints the folder and leaves it in place. Run one fixture at a time, because each run rebuilds `dist`.

`node scripts/browser-checks.mjs <fixture>` sets up a copy of a fixture with `init` and runs the browser checks of the studio in it, as CI does. It takes about seven minutes. Names of checks after the fixture, such as `studio frame`, run only those. Chromium comes from `pnpm exec playwright install --only-shell chromium`. To add a check, add its script to the list in that file.

Each check is also a script of its own. They write files into the app and remove them at the end, so use a copy of an app. `node scripts/review-check.mjs <app>` runs `design-kit review` in an app that has this build of the kit, and checks the studio in Chromium. `node scripts/review-frame-check.mjs <app> <folder>` checks the script inside the previews. `node scripts/review-approval-check.mjs <app>` checks review and approval. It writes test drafts and approvals into the app, and removes them at the end. `node scripts/review-comments-check.mjs <app>` checks Inspect, the comments and the pins in the same way. `node scripts/review-site-check.mjs <app>` checks the site preview, with a component and pages that it writes and removes. `node scripts/review-bundle-check.mjs <app>` builds a bundle and opens it from a subfolder. `node scripts/review-page-check.mjs <app>` reviews a pull request on the static page, with a hostile preview among the others. The scripts that start the studio take `--port` for its port, so all of these except `review-frame-check.mjs`. The bundle check and the page check take it for their own server. All seven take `--screenshots <folder>`. `node scripts/review-theme-check.mjs <app> <edits file>` makes each theme edit, compares the computed styles of every story, and fails when a story changed but its item stayed approved. It restores the theme at the end.

[ARCHITECTURE.md](ARCHITECTURE.md) describes the source folders and the rules between them.

## Releases

A push to `main` with a version that npm does not have starts `.github/workflows/release.yml`. It packs the tarball, records its hashes, and waits for approval of the `publishing` environment. The publish job stays off until the repository variable `DESIGN_KIT_PUBLISHES` is `true`.

Before the first release, an npm owner publishes `0.0.0` by hand with `npm publish --provenance=false`, then adds a Trusted Publisher for this repository, `release.yml`, and the `publishing` environment allowing direct `npm publish`. Configure required reviewers on the GitHub `publishing` environment before setting `DESIGN_KIT_PUBLISHES` to `true`.

## License

BSD-3-Clause. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists code from other projects.
