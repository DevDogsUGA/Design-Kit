---
name: design-system
description: Use before you create, change, or review a UI component, story, style, theme, or design token in a project that has a design-kit.json file. Covers draft components, approval status, promotion, and contrast rules.
paths:
  - "**/design-kit.json"
  - "**/components/ui-draft/**"
  - "**/components/ui/**"
  - "**/src/ui/**"
  - "**/*.stories.{ts,tsx}"
  - "**/src/design/**"
---

# Design system

Read `design-kit.json` in the app directory for the folder paths. Run every command from that directory. This skill calls the folders `ui-draft` and `ui`.

## Before you edit

1. Use the `component-docs` skill to find an existing component. Reuse it if it fits.
2. Use the `write-stories` skill before you write a component or a story.

## Status

Each story file and Foundations page has one status tag.

- `agreed`: a code owner approved it. Do not change its look or API unless the user asks for that change.
- `proposed`: someone chose a default. You may change it.
- `open`: nobody has decided. Ask the user. Do not pick a value.

Never write the `agreed` tag yourself.

## Add a base component

1. Run `npx --no -- design-kit add <name> --json`. Do not run `shadcn add`.
2. Read `themeTokensAdded` in the result. If it is not empty, tell the user which tokens were added to the theme file.
3. Edit the files in `ui-draft`. If `add` created a fallback story, replace it with real component states before promoting. For a component that shadcn does not have, create `ui-draft/<name>.tsx`, then run the same command to add its story.
4. Use the `test-stories` skill on the new stories.
5. Tell the user that the component is a draft and that pages cannot import it yet.

Do not import from `ui-draft` in a page or a composed component. Do not disable the lint rule that blocks it.

## Adopt an existing component

A component in `ui` that is listed in `storyCoverage.exclude` in `design-kit.json` has no approved story. To adopt it without moving it:

1. Write a story with the `proposed` tag beside it in `ui`, or run `npx --no -- design-kit add <name> --json` to create a starter story. The command does not overwrite the component.
2. Edit the story to show the component's real states.
3. Ask the user to review it. After the user approves it, run `npx --no -- design-kit promote <name> --json`. The command marks the story `agreed` and removes the exclusion.

## Promote

Run `npx --no -- design-kit promote <name> --json` only after the user says that the component is approved. Passing tests, a finished `ui-review` page, and silence are not approval.

If the command refuses, fix the cause it names. Do not move files by hand. Do not pass `--skip-checks` unless the user asks for it.

## Lint rules

When a lint rule fails, change the code to use a theme token or a scale class. If neither fits, ask the user.

- Do not edit `arbitraryValuesAllow`, `restyleAllow`, or `restyleContracts`.
- Do not add an `eslint-disable` comment, turn a rule off, or lower its severity.
- Do not wrap a fixed length in `calc()` or `clamp()`, or pair it with a percentage, to pass `shadcn/no-arbitrary-values` or `design-kit/no-arbitrary-modifiers`.
- Do not import a legacy page or component stylesheet into the theme CSS file to clear `shadcn/no-unknown-classes`. Redesign the page or component with theme tokens and `ui` components, then delete its stylesheet.
- Do not move legacy styles into CSS Modules (`*.module.css`). The Tailwind lint rules cannot check those classes.

## Tokens and contrast

- Use theme tokens. Do not use raw palette colors or hex values in components.
- When you add a text color or a background, add the pair to `contrastPairs` in `src/design/contrast.ts`.
- Never use a combination listed in `disallowedPairs`.
- Do not lower `minimum` or delete a pair to make a test pass. Report the ratio and suggest a token value.
- When you change a token on an `agreed` Foundations page, set that page to `proposed` and tell the user.

## Update

Run `npx --no -- design-kit update --json` after the Design-Kit package is upgraded, or when `doctor` reports `kit.update-available` or `skill.outdated`.

- `update` rewrites only the generated files that nobody has edited. For an edited file it reports `update.template-modified`. Show the user that warning, and do not overwrite the file.
- To check installed shadcn components for upstream changes, run `npx --no -- design-kit update --check-components --json`.
- Pass `--apply-components` only when the user asks. It updates components that have no local edits, which can change an `agreed` component.
- For `update.component-upstream-changed`, both the upstream file and the local file changed. Port the upstream fix by hand and keep the local edits. Ask the user first if the component is `agreed`.

## Before you finish

1. Run the project's lint and test scripts.
2. Run `npx --no -- design-kit doctor --json` and fix its errors.
3. List the drafts that need review, and offer the `ui-review` skill.
