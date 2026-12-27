---
name: design-prototype
description: Use when the user asks to compare design directions before the tokens and base components of a Design-Kit project are settled. Covers side-by-side variants, batched annotations, a three-layer synthesis plan, and the handoff to the design-system skill.
---

# Design prototype

Build several variants as stories, have the user compare and comment on them in the review studio, and combine the parts they keep into one candidate. Then move the result into Design-Kit and delete the variants.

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
2. Create `src/prototypes/<slug>/`. Only its own stories may import it, so the production build leaves it out.
3. Write one data fixture that every variant uses. Include real copy, long strings, missing values, and an empty state.
4. Build 2 to 5 variants. Each one must differ from the others on at least two axes.
5. State the axes of each variant before you write its code:

| Axis        | What to state                                      |
| :---------- | :------------------------------------------------- |
| Tokens      | Palette, type scale, radius, and spacing scale     |
| Layout      | Regions, reading order, and navigation             |
| Density     | Row height, padding, and items visible at one time |
| Interaction | How a person filters, opens, edits, and goes back  |

6. Give each variant its own CSS file that overrides the theme's CSS variables on the variant's root element. Select that element with an attribute, such as `[data-design="a"]`, because the lint rules reject a class that the theme does not declare. Classes such as `bg-primary` then use that variant's values, and Design-Kit's lint rules, which also check `src/prototypes/`, accept them.
7. Write one story file for each variant, with a title of its own such as `Designs/Event list A`. Write the same stories in each file: the usual data, long text, missing values, and the empty state.
8. List the variants in `design-review.json`, next to `design-kit.json`. A version is the Storybook id of the title. Write one decision for each question that the user has to answer, and state the axes in `description`:

```json
{
  "$schema": "./node_modules/@devdogsuga/design-kit/design-review.schema.json",
  "schemaVersion": 1,
  "designs": [
    { "id": "a", "name": "Agenda", "description": "Grouped by day, compact" },
    { "id": "b", "name": "Cards", "description": "Card grid, roomy" }
  ],
  "items": [
    {
      "id": "routes-event-list",
      "name": "Event list",
      "versions": { "a": "designs-event-list-a", "b": "designs-event-list-b" }
    }
  ],
  "decisions": [
    {
      "id": "event-layout",
      "name": "Layout",
      "items": ["routes-event-list"],
      "options": { "a": "One column by day", "b": "A grid of cards" }
    }
  ]
}
```

Do not edit the files at `paths.theme` or `paths.ui` in this step. Do not use `PrototypeCanvas` or the `annotations` option for new work, because both are deprecated.

## 2. Review in the studio

1. Run the story tests, and run `npx --no -- design-kit doctor --json`. Fix each `review.designs-invalid`. Doctor cannot see an id that Storybook does not have. The studio reports those to you as `problems`.
2. Ask the user to start `npx --no -- design-kit review`. Ask them to comment on all variants first, to say in each comment what to keep, change, or drop, to choose a design for each decision, and then to press Send feedback once.
3. Call `list_work`, then `get_item` with the `item` id. Without these tools, ask the user to add `npx --no -- design-kit mcp` to your MCP servers, or to paste the text from Copy as Markdown.
4. Read every comment and every requested change before you edit anything. If two comments conflict, ask the user which one wins.
5. After you made and tested a change, call `mark_addressed` with the `comment` id, the `version` from `get_item`, and a `summary`. For a requested change, call `mark_change_addressed` with the `change` id, the `version` of that change, and a `summary`. Only the user resolves, decides, and approves. Do not create, edit, or delete a file in `design-approvals/`.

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
4. Write stories for the candidate with a title of its own, and ask the user to comment on them in the studio. Fix the comments, and repeat until none is open.
5. Ask the user to approve the design of the candidate in the chat. Approve in the studio is for the drafts of the next step, because it writes an approval file for a story, and you delete the story of the candidate. Silence is not approval.

## 5. Hand off to Design-Kit

1. Write the frozen tokens to the file at `paths.theme`.
2. Add each color pair that the candidate uses to `contrastPairs` in `src/design/contrast.ts`. Add each rejected pair to `disallowedPairs` with a reason.
3. Create or split the `Foundations*.mdx` pages. Tag a page `proposed` when its values are chosen, and `open` when a question remains. Never write the `agreed` tag yourself.
4. Install each base component with `npx --no -- design-kit add <name> --json`. Do not run `shadcn add`.
5. Rebuild the base components as drafts that use the theme tokens. Pages cannot import a draft until it is promoted.
6. Delete `src/prototypes/<slug>/` once the drafts and their stories show the approved design. If the user approved a prototype in the studio, ask them first to click Withdraw approval there. Remove its designs, items, and decisions from `design-review.json`, or delete the file if nothing is left.
7. Switch to the `design-system` skill for the review of the drafts. Approve in the studio also promotes a draft. Run `npx --no -- design-kit promote <name> --json` only if the user approves the component without the studio.
