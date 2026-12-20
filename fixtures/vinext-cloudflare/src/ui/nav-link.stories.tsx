import type { Meta, StoryObj } from "@storybook/react-vite";
import { NavLink } from "./nav-link";

const meta = {
  title: "UI/NavLink",
  component: NavLink,
  tags: ["agreed"],
  args: { href: "/", children: "Home" },
} satisfies Meta<typeof NavLink>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
