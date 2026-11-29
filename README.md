# Letopis on Vault

The fork's **vault-image-build** branch is the source of truth for the image used on Vault. It uses a pinned upstream Linux amd64 image and a code-only overlay. Do not commit world data, runtime configuration, or credentials. The upstream MIT notice and image credits are retained.

See the [changelog](CHANGELOG.md) for the changes in each Vault version.

## Releasing a change

1. Update the displayed version and add its dated entry to CHANGELOG.md. Commit every runtime change to this branch. Give the commit a clear subject and describe what changed and how it was verified. Never leave the only copy of a fix in a running container.
2. If adopting upstream changes, update the pinned base and overlay together. Regenerate the overlay and effective runtime hash manifests and review the diff.
3. Push the branch. Runtime changes trigger the workflow. It verifies the runtime inventory, serves the app over HTTP, and cold-reopens a disposable saved world before publishing anything.
4. The workflow publishes the commit-specific image, promotes that digest to the moving **vault** tag, then records the exact digest and test run in the fork's GitHub Releases. Docs-only and workflow-only edits do not publish a new image. If recording the release fails, repair the release record before calling the work finished.
5. On Vault, use **Check for Updates** and **Update** in Unraid to deploy a reviewed release, then verify the running image, existing world, and autosave. Use the fixed image digest listed in GitHub Releases to identify an earlier build for rollback. The saved Unraid template normally tracks the moving **vault** tag.

This does not publish **latest** or change the fork's default branch. The **/data** volume is supplied only at runtime.
