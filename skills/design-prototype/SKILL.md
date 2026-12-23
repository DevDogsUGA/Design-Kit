---
name: design-prototype
description: Use when the user asks to compare design directions before the tokens and base components of a Design-Kit project are settled. Covers side-by-side variants, batched annotations, a three-layer synthesis plan, and the handoff to the design-system skill.
---

# Design prototype

Build several variants, have the user annotate them together, and combine the parts they keep into one candidate. Then move the result into Design-Kit and delete the variants.

Run every command from the directory that has `design-kit.json`. `paths.theme` and `paths.ui` are keys in that file. `<slug>` is a short name for the screen or flow, such as `event-list`.

## Scope

Use this skill before the tokens and base components are frozen. If the Foundations pages are already `agreed`, use the `design-system` skill, unless the user asks to reopen the design.

Other skills and tools do these jobs. Use the ones that are installed:

- Visual direction and critique: `impeccable` or `frontend-design`.
- Static UI and accessibility checks: `web-design-guidelines`.
- Browser inspection and screenshots: `agent-browser` or `@playwright/cli`.

Do not follow the `design-system.md` flow of the `shadcn` skill in a repository that has `design-kit.json`. That flow runs `shadcn add --all` into `ui/`, which skips drafts and review.

## 1. Diverge

1. Ask the user which screen or flow to explore, and which constraints are fixed, such as a logo or a brand color.
2. Create `src/prototypes/<slug>/`. Only development routes may import it. Leave those routes out of the production build.
3. Write one data fixture that every variant uses. Include real copy, long strings, missing values, and an empty state.
4. Build 2 to 5 variants. Each one must differ from the others on at least two axes.
5. State the axes of each variant before you write its code:

| Axis        | What to state                                      |
| :---------- | :------------------------------------------------- |
| Tokens      | Palette, type scale, radius, and spacing scale     |
| Layout      | Regions, reading order, and navigation             |
| Density     | Row height, padding, and items visible at one time |
| Interaction | How a person filters, opens, edits, and goes back  |

6. Give each variant its own CSS file that overrides the theme's CSS variables on the variant's root element. Classes such as `bg-primary` then use that variant's values, and Design-Kit's lint rules, which also check `src/prototypes/`, accept them.
7. Give each variant its own development route on the same origin.
8. Mount the variants side by side with `<PrototypeCanvas />` from `@devdogsuga/design-kit/prototype`, on one more development route. Pass each variant's `id`, `label`, `src`, and `axes`. `src` is the URL of its route, which the canvas loads in an `<iframe>`. By default the canvas shows a mobile width of 375 pixels and a desktop width of 1280 pixels.

Do not edit the files at `paths.theme` or `paths.ui` in this step.

## 2. Annotate in batch

1. Open the canvas in the browser. Check that every variant renders at both widths without console errors.
2. Ask the user to review the canvas with Agentation. Ask them to place the pins on all variants first, and then click Send once. The canvas groups the batch by variant and viewport and copies it as Markdown. Ask the user to paste it into the chat.
3. The canvas needs the `agentation` package for this. If the user does not want to install it, use an external MIT-licensed tool: `claude-annotate` or `browser-annotations`.
4. Ask the user to mark each pin as keep, change, or drop.
5. Read the whole batch before you edit anything. If two pins conflict, ask the user which one wins.

## 3. Plan the synthesis

Write a mapping table and get the user's approval before you write code. Keep three layers separate:

1. **System tokens.** Lock one winning token layer first. Its colors, type scale, spacing, and radii all come from one variant.
2. **Layout and information architecture.** Regions, reading order, and navigation may come from another variant.
3. **Component mechanics.** Each interaction, such as a filter or a drawer, may come from any variant.

This example has three variants, A, B, and C:

| Layer               | Source | Keep                    | Change                         | Drop                |
| :------------------ | :----- | :---------------------- | :----------------------------- | :------------------ |
| System tokens       | B      | All token values        | Darken the muted text          | Tokens from A and C |
| Layout              | A      | Two-column event list   | Use B's spacing and type scale | A's sidebar         |
| Component mechanics | C      | Filter chips with count | Use B's colors and radius      | C's modal           |

Re-skin a borrowed layout or component with the winning token layer. Do not copy raw colors, font sizes, or radii from another variant. If the winning layer lacks a value that a borrowed part needs, propose one new token in the table.

## 4. Synthesize and refine

1. Build one candidate in `src/prototypes/<slug>/` from the approved table. Use the same data fixture.
2. Calculate the WCAG contrast ratio of every text, icon, and control border pair. Text needs 4.5. Large text, icons, and control borders need 3.
3. List every custom `--text-*` and `--spacing-*` name. Check that each one is defined once in the winning token layer, and that no class uses an undefined name.
4. Add the candidate's route to the canvas and run one short annotation pass. Fix the pins, and repeat until none is open.
5. Ask the user to approve the candidate. Silence is not approval.

## 5. Hand off to Design-Kit

1. Write the frozen tokens to the file at `paths.theme`.
2. Add each color pair that the candidate uses to `contrastPairs` in `src/design/contrast.ts`. Add each rejected pair to `disallowedPairs` with a reason.
3. Create or split the `Foundations*.mdx` pages. Tag a page `proposed` when its values are chosen, and `open` when a question remains. Never write the `agreed` tag yourself.
4. Install each base component with `npx --no -- design-kit add <name> --json`. Do not run `shadcn add`.
5. Rebuild the base components as drafts that use the theme tokens. Pages cannot import a draft until it is promoted.
6. Delete `src/prototypes/<slug>/` and its development routes once the drafts and their stories show the approved design. Search for leftover imports of that folder.
7. Switch to the `design-system` skill for the Storybook review. Run `npx --no -- design-kit promote <name> --json` only after the user approves the component.
