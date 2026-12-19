import preview from "#.storybook/preview";

import { __Component__ } from "./__file__";

const meta = preview.meta({
  title: "ui/__Component__",
  component: __Component__,
  tags: ["autodocs", "proposed"],
});

export default meta;

export const Default = meta.story();
