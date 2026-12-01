# Working on this Letopis fork

Use one fork with two standing branches: `dev` for work and upstream integration, and `main` for tested release source. Fetch from upstream; never push there unless the owner specifically asks and has access. Do not add standing branches or substitute a second fork.

Use the existing Letopis Dev container for testing. Do not create extra test or rollback containers or standing copies of the world. Keep Dev stopped when idle. If a real-world snapshot is needed, use an owner-approved, consistent snapshot to refresh only the existing Dev data; never write, pause or restart production for this without explicit approval. Do not send world data or credentials to GitHub.

Normal pushes run checks and do not publish images. For a release, qualify the clean owner-approved display version from `main`, verify the exact artifact and run that exact image in Dev. Check the viewer version, core endpoints, world advance, clean save and reopen. Keep this separate from any promised real-world-scale performance claim. The guarded publisher must copy the exact qualified image, verify the versioned image and GitHub release, and only then move the existing `:vault` tag. Do not rebuild, reuse stale approvals, or publish a synthetic test version.

Production follows `:vault`; the owner applies it manually using Unraid **Update**. A check may refresh only Letopis's update status. Never click Update, pull on production, change the live world, or restart production for this release workflow.
