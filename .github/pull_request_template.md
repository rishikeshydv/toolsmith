## Linked issue

Closes #<!-- issue number, or write "none" for a small fix -->

## What and why

<!-- What does this change, and why? Say what a reviewer cannot see from the diff. -->

## How it was tested

<!-- Commands you ran and what you saw. For a bug fix, the test that failed before and passes now. -->

## Checklist

- [ ] `make lint` passes
- [ ] `make test` passes
- [ ] `pnpm --dir app build` passes (CI runs it)
- [ ] Tests added or updated for the change
- [ ] Docs updated if behaviour changed (`README.md`, `docs/guide.md`, a package README)
- [ ] Generated files regenerated if I changed what feeds them (see "If you changed generated files" in CONTRIBUTING.md)
- [ ] No credentials, tokens or personal data in the code, tests, logs or description
- [ ] The pull request targets `main`
