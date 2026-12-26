import { existsSync } from "node:fs";

/**
 * The checks write files into the app and delete them at the end. So they stop
 * before they change anything when the app has a file of that name.
 */
export function refuseExisting(files) {
  const own = files.filter((file) => existsSync(file));
  if (own.length === 0) return;
  console.error(
    `The app already has ${own.join(", ")}. This check would replace and delete it, so run the check in a copy of the app without it.`,
  );
  process.exit(2);
}
