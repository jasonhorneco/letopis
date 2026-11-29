# Letopis on Vault

This branch builds the Vault package independently of the fork's default branch. The application is based on the pinned upstream Linux amd64 image and carries the exact code-only overlay; it does not include world data, runtime configuration, or credentials. The upstream MIT notice and image credits are retained.

A push to this branch publishes an immutable revision tag and promotes it to `ghcr.io/jasonhorneco/letopis:vault` only after the file inventory, HTTP startup, and save/reopen checks pass. It does not publish `latest`, change the fork's default branch, or start a GitHub release. Unraid updates should be applied manually.

When adopting upstream changes, update the base and overlay together, regenerate the verified application manifest, and review the release diff before pushing. The `/data` volume is supplied only at runtime.
