import { Command } from "commander";
import { KIT_VERSION } from "../core/version";
import { runSkill } from "./skill";

const program = new Command("design-kit")
  .description("Draft, review, and promote shadcn/ui components.")
  .version(KIT_VERSION)
  // Commander exits 1 on a bad flag. Design-Kit uses 2, because 1 means that a
  // check failed.
  .exitOverride((error) => process.exit(error.exitCode === 0 ? 0 : 2))
  .action(() => program.help());

program
  .command("skill")
  .description("Print the bundled design-system agent skill.")
  .action(() => {
    runSkill();
  });

await program.parseAsync();
