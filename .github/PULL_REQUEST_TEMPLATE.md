<!--
Thanks for contributing to Weavestream!

Please review CONTRIBUTING.md before opening this PR.
Security issues go through SECURITY.md, not this form.
-->

## Summary

<!-- What does this change and why? Keep it focused on the "why". -->

## Security notes

<!-- New endpoints, authz/crypto/data-access changes, new dependencies,
security-relevant config. Write "None" if there are none. -->

## Related issues

<!-- Closes #123, Refs #456 -->

## Type of change

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] New feature (non-breaking change that adds functionality)
- [ ] Breaking change (fix or feature that changes existing behavior)
- [ ] Documentation-only
- [ ] Build / CI / tooling

## Checklist

- [ ] `pnpm lint` passes
- [ ] `pnpm typecheck` passes
- [ ] `pnpm test` passes (or new tests added for the behavior)
- [ ] Env var docs updated per CONTRIBUTING.md (`docs/configuration/environment.md`, and `.env.example` for required vars)
- [ ] Added a Prisma migration (if schema changed) and CI's `prisma-migrate-dry-run` is green
- [ ] Added an entry under `## [Unreleased]` in `docs/overview/changelog.md`
- [ ] Followed the rules in [AGENTS.md](../AGENTS.md)
- [ ] I agree my contributions are licensed under AGPL-3.0 (see [CONTRIBUTING.md](../CONTRIBUTING.md))
