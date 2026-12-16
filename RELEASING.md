# Releasing

For maintainers. This describes what the repository actually does today, which is smaller than a full release process.

## Overview

Toolsmith does not publish a package, a container image to a public registry, or a documentation site, and it does not create tags or GitHub Releases. The only automated delivery is a **staging deploy of the app** from CI, and it is switched off until the AWS settings below exist.

The gateway, the importer and the sandbox worker are not deployed by CI.
<!-- TODO(docs): say how the gateway, importer and sandbox worker are deployed, and where (the production plan in docs/DECISIONS.md mentions Linux hosts with gVisor). -->

## Versioning

There is no versioning scheme in use. `app/package.json` says `0.1.0` and nothing updates it. Milestones in [MILESTONES.md](MILESTONES.md) mark progress, not versions.
<!-- TODO(docs): choose a scheme (for example SemVer) and when to start tagging, if releases are planned. -->

## Who can release

Anyone who can merge to `main` can trigger the staging deploy, because it runs on every push to `main`. The workflow signs in to AWS with GitHub's OpenID Connect identity, so no access keys are stored in GitHub. It needs these repository **variables** (Settings > Secrets and variables > Actions > Variables), set to your AWS values:

- `AWS_STAGING_ROLE_ARN`: the IAM role GitHub assumes
- `AWS_REGION`
- `ECR_REPOSITORY`
- `ECS_STAGING_CLUSTER`
- `ECS_STAGING_SERVICE`

The ECS service must already have a task definition whose first container is the app image, with the app's environment (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`) and a Postgres database behind it. See [docs/handoff/M1.md](docs/handoff/M1.md).

## When

On every push to `main`, after the `test` job passes. If `AWS_STAGING_ROLE_ARN` is not set, the `deploy-staging` job is skipped, not failed.

## Steps

All of these are automated by the `deploy-staging` job in [.github/workflows/ci.yml](.github/workflows/ci.yml):

1. Merge a pull request into `main`.
2. The `test` job runs `make install`, `make lint`, `make test` and `pnpm --dir app build`.
3. `deploy-staging` builds the app image from `app/Dockerfile` and pushes it to ECR, tagged with the commit SHA.
4. It copies the service's current task definition, points its first container at the new image, and registers that as a new revision.
5. It updates the ECS service to the new revision and waits until the service is stable.

## Verify

Open the workflow run for the merge commit and check that `deploy-staging` ran (not "skipped") and finished. **A green run does not prove staging deployed**: a skipped job also shows green. Then open the staging URL and sign in.
<!-- TODO(docs): add the staging URL and a smoke test (for example a health check) once staging exists. -->

## Hotfixes and backports

There are no release branches. A fix goes through a pull request to `main` and deploys with it.

## Rollback

Each deploy registers a new ECS task definition revision, so earlier revisions remain in ECS. To roll back, point the ECS service at an earlier revision (`aws ecs update-service --cluster <cluster> --service <service> --task-definition <family>:<revision>`) or revert the commit on `main` and let the deploy run again.
<!-- TODO(docs): confirm the rollback procedure against the real staging service; it has not been run, because staging did not exist when this was written. -->
