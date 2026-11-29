# Letopis-only shutdown guard for Vault

On Vault's Unraid 7.4.1, the Docker tab's Update action bypasses the container's configured stop grace period and uses the server-wide Docker Stop Timeout. Keep the server-wide policy unchanged for UPS shutdowns.

The installer checks the exact native updater before patching it. Only the **Letopis** container using **ghcr.io/jasonhorneco/letopis:vault** gets the special update path. Docker is told not to force-kill Letopis, and the updater waits up to 20 minutes for exit code 0. If it cannot confirm a clean exit, it stops before removing the old container. Other containers and ordinary shutdown behavior are unchanged. They do not inherit the 20-minute wait.

The Vault boot hook runs the installer before starting the Unraid management service. The installer is idempotent. After an Unraid upgrade that changes the native updater, it logs a mismatch and leaves the new vendor file alone; verify the guard before using Update again. Do not disable the checksum gate to force installation on an unknown version.

To verify on the server, run **letopis-update-guard.py check** with Python 3. This runs the guard's isolated test cases and checks the native PHP file without modifying it. To undo it, remove its labeled boot-hook block and run the same installer with **restore**. No application data is touched.

This infrastructure-only change does not publish a new Letopis container.
