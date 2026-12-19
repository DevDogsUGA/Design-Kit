# Agent instructions

1. Read `ARCHITECTURE.md` before you add a module or an import between folders under `src/`.
2. Run `pnpm lint && pnpm typecheck && pnpm test` before you commit.
3. Run `pnpm fixture vite-tanstack build` and `pnpm fixture vinext-cloudflare build` after a change to `package.json`, `tsdown.config.ts`, or an exported type. Run one at a time.
4. Update `schema.json`, `src/core/config.ts`, and the cases in `tests/unit/config.test.ts` together.
5. Pin exact versions that are at least one day old in `devDependencies` and in the fixtures. Check that pnpm added no `minimumReleaseAgeExclude` entry to a `pnpm-workspace.yaml`.
6. Pin GitHub Actions to commit SHAs. Never add a secret to `ci.yml`.
7. Do not publish to npm. A person approves each release.
