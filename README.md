# Design-Kit

Design-Kit is a component workflow for apps with Storybook 11. It works with any framework that Storybook supports, and it has extra parts for shadcn/ui and Tailwind CSS v4. Base components start as drafts. A person reviews them in the review studio, and an approval moves them into the folder that pages may import.

The package is published on npm as [`@devdogsuga/design-kit`](https://www.npmjs.com/package/@devdogsuga/design-kit).

## Get started

You need Node 22.20, 24, or 26 and later, and an app on React 19 with Vite 8, [Vite+](https://viteplus.dev) or [vinext](https://vinext.dev). For another framework, read [Other frameworks](#other-frameworks) first. The commands use npm. [Package managers](#package-managers) has the ones for pnpm, Yarn and Bun, with another one for the first install.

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

| Part                                      | Purpose                                                                    |
| :---------------------------------------- | :------------------------------------------------------------------------- |
| `design-kit` command                      | `init`, `add`, `review`, `promote`, `update`, `doctor`, `mcp`, and `skill` |
| `@devdogsuga/design-kit/eslint`           | A flat config preset that rejects an import of a draft outside a story     |
| `@devdogsuga/design-kit/vitest`           | Assertions for color contrast and story coverage                           |
| `@devdogsuga/design-kit/storybook`        | Storybook config factories, status badges, and blocks for token pages      |
| `@devdogsuga/design-kit/storybook/base`   | The config factories and badges without React, and `mountHtmlPage`         |
| `@devdogsuga/design-kit/storybook/blocks` | The blocks for token pages alone                                           |
| `@devdogsuga/design-kit/prototype`        | `<PrototypeCanvas />`, which shows design variants side by side            |
| `schema.json`                             | JSON Schema for `design-kit.json`, the config file in each app             |
| `design-review.schema.json`               | JSON Schema for `design-review.json`, the designs to choose from           |

The package has no root entry, so `import "@devdogsuga/design-kit"` fails.

## Setup

`init` adds the script `review`, which starts the review studio, unless `package.json` has a script with that name. It also adds `design-kit update --on-prepare` to the `prepare` script in `package.json`. After an install, that script offers to update the generated files when the package is newer than they are. Pass `--no-prepare` to leave the script out. Pass `--disable-telemetry` to persist `disableTelemetry: true` in `design-kit.json` so `.storybook/main.ts` stays managed by `design-kit update`.

When the app has Tailwind CSS and no `components.json`, `init` looks at your CSS files first. An app without Tailwind CSS needs no `components.json`, as [Without Tailwind CSS](#without-tailwind-css) says.

- If `design-kit.json` already names the theme file, or one CSS file imports Tailwind CSS and has your own variables or rules, `init` writes `components.json` with that file, the first import alias of the source folder in `tsconfig.json`, and the style `nova` for the library of your components, such as `base-nova`. It does not change your styles.
- If one CSS file only loads Tailwind CSS, and no other file sets variables or names that import, `init` runs `shadcn init` with the preset `nova`. That adds packages, writes the variables of the preset to the file, and can load its font in the root layout. Look at those files before you commit. To choose another preset, run `shadcn init` yourself before `init`.
- In any other case `init` stops, says why, and changes nothing. Create `components.json` yourself then. A variable that only the rules of one class set and use, such as `--logo-size` in `.logo`, does not count as a variable of the app.

When the app has no test script, `init` adds `"test": "vitest run --project unit"`. When the `include` of the unit tests leaves out `design-kit.test.ts`, `init` says so, because the contrast test would not run.

When `components.json` has an alias that `tsconfig.json` does not have, `init` stops before it creates `design-kit.json`, and names both. In an app that is set up already, `doctor` reports the alias. An alias that starts with `#` may come from `imports` in `package.json` instead. `utils` and `components` may also name a package of the app.

For the alias `#ui`, write the entry `"#ui/*": "./src/ui/*.tsx"` in `imports`. Then TypeScript and Vite find `src/ui/button.tsx` for `#ui/button`. Node finds the same file, but it cannot run a `.tsx` file without a loader for JSX. An entry for a folder or its index file, such as `"#ui": "./src/ui/index.ts"`, also gives Design-Kit the folder. With such an entry, or with `"#ui/*": "./src/ui/*"`, TypeScript does not find `#ui/button`. `add`, `update`, `promote` and Approve in the studio check each import that they write through an alias of `tsconfig.json` or `package.json`. They ask where it leads in TypeScript, and in the dev server and a build of the app and of its Storybook. When one of them does not find the file of the component, they write a relative import. That also holds when an entry of its own, such as `"#ui/button": "./src/legacy/button.tsx"`, or a condition, such as `production` or `storybook`, leads it to another file. When `package.json` has `imports`, Vite looks for each import that starts with `#` only there, so an entry in `tsconfig.json` alone is not enough for `#ui`. When neither file has the alias, it may come from the Vite config, which the commands do not read. They then write the alias without this check. `update` keeps a component as it is when someone changed an import so that it leads to another file. shadcn ignores an entry with text after the `*`, such as `"#ui/*.js"`. When there is no other entry for the alias, or an entry names a file that is not an index file, `init` stops and names the entry to add.

In a repository with several apps, run each command in the folder of the app, or pass `--cwd <folder>`. Each app has its own `design-kit.json`, Storybook, and approvals. Unless you pass `--no-skills`, Storybook installs its skills once, usually in the root of the repository.

In an interactive terminal, `init` asks which color schemes the app supports. Select `light`, `dark`, or both. Pass `--color-schemes` to answer without the prompt. When `dark` is the only scheme, Storybook's docs pages use the dark theme.

When `paths.theme` uses unconditional `@import` rules for local or package `.css` files, `init`, `doctor`, and the Vitest contrast checks follow those imports in cascade order. A file that the cascade applies twice counts twice, and the later copy wins. As in a browser, an `@import` after any rule other than `@charset`, another `@import`, or `@layer a, b;` does not count. An `@import` of a theme file with `layer` or `layer(name)` stops the check with an error, because Design-Kit cannot measure the precedence of cascade layers. List those files in `cssFiles` instead, or remove the `layer` modifier.

The contrast checks find a dark theme under the selector of `@custom-variant dark`, `.dark`, or `[data-theme="dark"]`, alone or after `:root` or `html`, and not inside `@media`. For another one, such as `body.dark`, pass `scopes: { base: [":root"], dark: [":root", "body.dark"] }` to `defineDesignKitTests()`. When `colorSchemes` lists both schemes and the contrast test finds no dark theme, it fails, and `doctor` warns. To measure only the light theme, pass `scopes: { base: [":root"] }`.

`init`, `doctor`, and `update` take the selector of the dark theme from the same function as the contrast checks without `scopes`, and then `init` records both color schemes. The theme switcher that they generate in `.storybook/preview.ts` sets what the rules with that selector read. That is a class, such as `dark` for `.dark` and `:root.dark`, or an attribute, such as `data-theme="dark"`. For the light theme the attribute is `light`, or `default` when the dark theme itself uses the value `light`. When the rules need something else, such as `[data-dark]` without a value, you write the decorator. `doctor` reports `theme.dark-switch` for such a theme when the app has both color schemes and `.storybook/preview.ts` is still the generated file. After any edit to that file, `doctor` does not check whether its switcher works. A run of `init` keeps the `colorSchemes` of an existing `design-kit.json`. If an earlier version recorded only `light` for such an app, pass `--color-schemes light,dark` once, and then run `design-kit update`.

When `components.json` points `aliases.utils` at an existing local helper file that exports `cn` and does not import `cn`, and `package.json` does not declare `cn`, `init` skips installing the `cn` package. `add` and `update --apply-components` then rewrite bare `cn` imports in drafts, hooks, and downloaded registry stories to `aliases.utils`. Every name that a file imports from `cn` must be exported by the helper. Otherwise `add` rolls back with `add.unsupported-utils-import`, and `update` skips the component with `update.unsupported-utils-import`.

### Base UI, Radix and React Aria

The components of shadcn exist for several libraries. `style` in `components.json` names the one of the app, such as `base-nova` or `radix-nova`. A style without such a prefix, such as `new-york`, is for Radix. No command changes the library of an app that has a `components.json`.

In an app without `components.json`, `init` looks at the imports of your scripts:

| The app imports                                          | New components use |
| :------------------------------------------------------- | :----------------- |
| None of these libraries, or only `@base-ui/react`        | Base UI            |
| `radix-ui` or `@radix-ui/*`                              | Radix              |
| `react-aria-components`                                  | React Aria         |
| `@ui-sdk/react`                                          | UI SDK             |
| Two of them, except for Base UI beside one of the others | What you answer    |

Without a prompt, `init` stops for two libraries. Pass `--base radix` or `--base aria` then. `--base` also takes `base` and `ui-sdk`. `init` refuses a value that contradicts the components of the app.

`add` writes the example story for the library of the app. Base UI, Radix and React Aria have such stories. UI SDK has none, so each of its components gets the fallback story, and `doctor` says so. shadcn has no `menubar` and no `navigation-menu` for React Aria.

### Components of other registries

`add` takes the name of a component of shadcn, a name of another registry such as `@acme/hero`, an address, or a local file such as `./hero.json`. `upstreamComponents` in `design-kit.json` has an entry for each component that `add` wrote:

| Field           | Contents                                                                                      |
| :-------------- | :-------------------------------------------------------------------------------------------- |
| `hash`          | The SHA-256 of the file as it came from the registry                                          |
| `shadcnVersion` | The version of the `shadcn` command that fetched it                                           |
| `source`        | What you gave to `add`. Missing for a component of shadcn itself, and `null` for a local file |

`version` and `commit` are allowed too, but no command writes them yet.

An address with a user, a query or a fragment can hold a token. `add` installs such a component, records nothing, and says so. `update --check-components` fetches each component from its source and compares it. When a registry does not answer, only its own components have an error. `update` never asks for a sign-in, and it reads no `.env` file. So a private registry works only when the variables that `components.json` names are set in the environment. `update` cannot compare a component of a local file, and says so.

### Without Tailwind CSS

An app has Tailwind CSS when a `package.json` from the app up to the root of the repository lists `tailwindcss` or a package that starts with `@tailwindcss/`, or when the theme file imports it. When Design-Kit cannot read one of these files, it assumes that the app has Tailwind CSS.

In an app without it, `init` installs no Tailwind package, no `cn` and no starter components, and writes no `components.json`. `init` takes the one CSS file with custom properties as the theme file. When there are several or none, name the file with `--theme src/styles/theme.css`. The contrast checks and the page Foundations need only custom properties, and no `@theme`.

Everything except `add` works without `components.json`. `add` needs it, because it installs components of shadcn. The lint rules about class names are off, and `doctor` says so in one line. The rules about folders and stories stay on.

### Other frameworks

`framework` in `design-kit.json` is `"vite"` or `"vinext"`, another name, or missing. For another name, or none, Design-Kit has no list of site pages, so the studio has no site preview, and `add` writes no stories. Everything else works.

`init` writes `"vite"` for every app that lists `vite`, also for one with Vue or Svelte. The studio then has a site preview, but the list of pages is empty unless the app has TanStack Router.

1. Run `npx storybook@latest init`. It finds the Storybook package for the framework, such as `@storybook/vue3-vite`.
2. Run `npx @devdogsuga/design-kit init`. It keeps your `.storybook/main.ts`, and says what to change in it.

`@devdogsuga/design-kit/storybook` imports React. `@devdogsuga/design-kit/storybook/base` has the same functions without it, and `framework` is required:

```ts
// .storybook/main.ts
import { createStorybookMain } from "@devdogsuga/design-kit/storybook/base";

export default createStorybookMain({ framework: "@storybook/vue3-vite" });
```

```ts
// .storybook/preview.ts
import { createStorybookPreview } from "@devdogsuga/design-kit/storybook/base";

import "../src/styles/theme.css";

export default createStorybookPreview();
```

`createStorybookPreview()` in this entry has no options `addons` and `annotations`. Storybook itself adds what the addons in `main.ts` need. The default list of stories has only `.stories.ts` and `.stories.tsx` files, so pass `stories` when you have others.

`createStorybookTestProject()` then extends the Vite config of the app. So the story tests get the plugin of the framework, such as `@vitejs/plugin-vue`, and the CSS options from there.

Story tests need Vite. When the package of the framework does not depend on `@storybook/builder-vite`, `createStorybookMain()` leaves out `@storybook/addon-vitest`. `promote` and Approve then run only ESLint, and `promote` warns with `promote.no-story-tests`.

### Component files

A `.tsx`, `.jsx`, `.vue`, `.svelte` or `.astro` file in the `ui` or draft folder is a component, and the story coverage test asks for its story. A file of any other type, such as `.ts` or `.dart`, is a component only when a story with its name is beside it. A story is a file that ends in `.stories.ts`, `.stories.tsx`, `.stories.js` or `.stories.jsx`.

When two files could be the component, such as `card.vue` and `card.tsx`, the test and `promote` report both and choose none. A file from the list above wins over a `.ts` or `.js` file, and that one wins over every other type.

`promote` changes the imports of a component that it moves. It cannot do that in a file of another type, such as `.dart`, so it moves the file as it is and says so.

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

When you add a file that takes the place of another one in an import, such as `card.ts` beside `card/index.ts`, Storybook starts again. The same happens when you delete such a file, and when an install replaces a package with another version. A new package needs no restart. Storybook may also start again after an edit when a plugin of your app gives a different output each time. The previews say so for some seconds and then open by themselves. Your comments, your decisions and an unsaved note stay. The studio takes back a check or an approval of a variation that came shortly before, because it can be about the old file.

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
- An edit to a file of another package in the same Git repository that the item, the theme or `.storybook` imports, also when Git ignores that file. When the file is missing, the studio says which package to build. Until then nobody can approve the item. The approval counts again after the build if nothing else changed. A file that a build writes counts as it is on disk. The words in it count as names too, so an edit of a theme rule that has one of these names opens the item.
- An edit to `imports` or `exports` in a package.json that leads an import of the item to another file. Other edits of package.json open nothing. When `imports` of the app name one file for the dev server and another one for a build, as with the condition `production`, both files count.
- Another size for a device in `design-kit.json`.
- A change from two color schemes to one, or back. With one, the previews get no theme.
- Another choice for one of its decisions, or a new decision about it. An edit to a design that the decision compares opens the item only when the item's own files import it. When a decision is settled and its items are approved, you can delete the stories of its designs and remove it from `design-review.json`. The approvals stay valid.
- A check that fails later. Fix it or waive it, and the same approval counts again.

The studio does not follow `import.meta.glob`, a computed `import()`, `resolve.alias` in the Vite config, imports that `additionalData` in the Vite config adds to Sass and Less files, imports in Stylus files, `@plugin` in Less, or packages in `node_modules`. It also does not follow a folder entry such as `"#x/"` in the `imports` of package.json, and it does not notice when two aliases in tsconfig.json change places. For `url()` in a style sheet, it reads package.json with the conditions for `@import`. A change there does not open an item again. A new picture in `public` under the same address does not open one either. When `x.ts` and `x.tsx` lie side by side, a vinext app can load another file than the review shows, so give them different names.

The studio reads `.vue`, `.svelte` and `.astro` files without their compilers. Nobody can approve an item while one of its files has a block in a language that the studio cannot read, such as Pug or Stylus, or takes a Vue template from another file with `<template src>`. The reason names the file and says what to change. A path with an alias in a Vue template, such as `src="@/logo.png"`, counts like an import.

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

### After a killed command

If something kills Approve, `promote`, or `add`, some files can be half changed. `design-kit doctor` reports this as `recovery.open`. The next `review`, `promote`, or `add` restores the files before it does anything else, and names them in `recovery.restored`. Approve in a running studio also restores the files of a killed command.

While another command changes files, `review`, `promote`, `add` and Approve wait up to 2 seconds and then stop with `files.busy`. An open studio keeps its last review meanwhile, and takes no marks or checks until that command ends.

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

An app without React uses the entry of [Other frameworks](#other-frameworks).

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

`createStorybookMain()` also loads the addon `@devdogsuga/design-kit/storybook/preset`, which `design-kit review` needs. It does nothing in your own Storybook and in story tests. When your `main.ts` calls only `createStorybookViteConfig()`, add the addon yourself:

```ts
// .storybook/main.ts
addons: ["@devdogsuga/design-kit/storybook/preset"],
```

Without that line `design-kit review` stops with `review.addon-missing`, and `doctor` reports `storybook.addon`.

Pass the same aliases to `createStorybookTestProject()` in the Vitest config, so the story tests use the stubs too.

`createStorybookTestProject()` also accepts `launchArgs` for Chromium, `contextOptions` for Playwright's `browser.newContext()`, and `optimizeDeps` to pre-bundle extra packages alongside installed shadcn component packages. When `launchArgs` includes `--force-device-scale-factor=1.25` and `contextOptions` does not set `viewport`, `deviceScaleFactor`, or `isMobile`, the helper sets `viewport: null` on Vitest 4 and `deviceScaleFactor: 1.25` on Vitest 5 so the scale applies in both versions.

## Pages that a server sends

A server can send a page as HTML, without a framework in the browser. `mountHtmlPage(root, page)` shows such a page in a story. `HtmlPage` from `@devdogsuga/design-kit/storybook` does the same as a React component.

```ts
// src/portal.stories.ts, with @storybook/html-vite
import { mountHtmlPage } from "@devdogsuga/design-kit/storybook/base";
import { portalPage } from "../server/portal-page";

export default { title: "Pages/Portal", tags: ["proposed"] };

export const SignedOut = {
  render: (_args, { canvasElement }) => {
    const root = document.createElement("div");
    canvasElement.replaceChildren(root);
    mountHtmlPage(root, {
      ...portalPage({ title: "Portal" }),
      globals: { fetch: async () => Response.json({ signedIn: false }) },
    });
    return root;
  },
};
```

| Field     | Value                                                                 |
| :-------- | :-------------------------------------------------------------------- |
| `html`    | The markup of the body                                                |
| `css`     | Optional. The styles, which count while the page is mounted           |
| `script`  | Optional. The text of a classic script, which runs after the markup   |
| `globals` | Optional. Names that the script finds before the global ones, by name |

Call the function of your server that makes the page, and do not copy its output. The story then imports the file of the server, so an edit there opens the approval of the page again. A browser loads that file too, so it must not need a `node:` module when it loads. Move the markup, the CSS and the script to a file of their own if it does.

`mountHtmlPage` returns a function that takes the page back: the markup, the styles, the timers and the listeners on the root. It also removes the listeners that the script added to `window` and `document` while it ran. A second call with the same root does this first. With a script, `root` must already be in the document.

No form is sent, and the listeners of the page still run. A link does not leave the preview, except one to a place in the same page, such as `#top`.

The page differs from a real one in these points:

- The script runs in a function. A `var` or a `function` at its top level is not global.
- An attribute such as `onclick="save()"` finds only what the script puts on `window`, as in `window.save = save`.
- `setTimeout`, `setInterval` and `requestAnimationFrame` stop with the page. A timer that the script starts through `window.setTimeout` does not.
- A `<script>` tag inside `html` does not run. Pass its text as `script`.
- A script that sets `location.href` leaves the preview. Pass a stand-in for `location` in `globals`.

In `HtmlPage`, keep the object for `globals` outside the function that renders the story. A new object mounts the page again.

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

`node scripts/browser-checks.mjs <fixture>` sets up a copy of a fixture with `init` and runs the browser checks of the studio in it, as CI does. It takes about 12 minutes. Names of checks after the fixture, such as `studio frame`, run only those. Chromium comes from `pnpm exec playwright install --only-shell chromium`. To add a check, add its script to the list in that file.

Each check is also a script of its own. They write files into the app and remove them at the end, so use a copy of an app. `node scripts/review-check.mjs <app>` runs `design-kit review` in an app that has this build of the kit, and checks the studio in Chromium. `node scripts/review-frame-check.mjs <app> <folder>` checks the script inside the previews. `node scripts/review-approval-check.mjs <app>` checks review and approval. It writes test drafts and approvals into the app, and removes them at the end. `node scripts/review-comments-check.mjs <app>` checks Inspect, the comments and the pins in the same way. `node scripts/review-site-check.mjs <app>` checks the site preview, with a component and pages that it writes and removes. `node scripts/html-page-check.mjs <app>` checks `mountHtmlPage` and `HtmlPage` in Chromium without Storybook. All of these except `review-frame-check.mjs` and `html-page-check.mjs` start the studio and take `--port` for its port. All six take `--screenshots <folder>`. `node scripts/review-theme-check.mjs <app> <edits file>` makes each theme edit, compares the computed styles of every story, and fails when a story changed but its item stayed approved. It restores the theme at the end.

[ARCHITECTURE.md](ARCHITECTURE.md) describes the source folders and the rules between them.

## Releases

A push to `main` with a version that npm does not have starts `.github/workflows/release.yml`. It packs the tarball, records its hashes, and waits for approval of the `publishing` environment. The publish job stays off until the repository variable `DESIGN_KIT_PUBLISHES` is `true`.

Before the first release, an npm owner publishes `0.0.0` by hand with `npm publish --provenance=false`, then adds a Trusted Publisher for this repository, `release.yml`, and the `publishing` environment allowing direct `npm publish`. Configure required reviewers on the GitHub `publishing` environment before setting `DESIGN_KIT_PUBLISHES` to `true`.

## License

BSD-3-Clause. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists code from other projects.
