# Changelog

This records the changes in Vault builds of Letopis. Upstream versions are separate.

## 2.7 - 2026-11-29

- **Performance:** Build each band’s pairing shortlist once instead of repeatedly scanning the full band. Pairing rules, candidate order, and random draws are unchanged. Neighbor searches are unchanged.
- **Validation:** In a 256,000-resident synthetic world, pairing took 36.08 seconds instead of 62.43 seconds. Two consecutive checkpoints and the ordered SQLite results matched exactly. Live-world speedup has not been measured.
- **Upgrade:** Uses the existing world and database. No migration or reset is required.

## 2.6 - 2026-11-29

- **Version display:** Replaced the inherited viewer label with a simple Vault release number. No simulation changes.
- **Release process:** Verified image builds now create a GitHub Release with the exact image digest and build results.

## Initial Vault image - 2026-11-29

- Published the tested Vault build to its own GitHub Container Registry channel so Unraid can detect and install updates.
- Carried over the existing simulation and checkpoint fixes and the separate map reader. Kept the same Vault world, database, and viewer address.

## Vault-only operations - 2026-11-29

- Added a reboot-persistent guard for Letopis’s Unraid Update action. It waits for a clean shutdown without changing other containers’ timeout. If the wait expires, the update does not replace the container; the original stop request may still finish later.
- Recheck the guard after Unraid OS upgrades. This host-only change does not publish an application image.
