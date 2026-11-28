# Contributing

1. Branch from `main`, keep each pull request to one self-contained change, and put tests in the same change as the code they cover.
2. Use conventional commit prefixes (`feat`, `fix`, `refactor`, `test`, `docs`, `ci`, `chore`) with a body that says why.
3. Before pushing, run:

   ```bash
   docker-compose up -d --wait
   pnpm lint && pnpm typecheck && pnpm test
   ```

4. Pull requests merge with a merge commit once CI passes.

Read [docs/architecture.md](docs/architecture.md) first: a change must keep its invariants, in particular one writer per production, exactly-once commitment and no quote text from the model.
