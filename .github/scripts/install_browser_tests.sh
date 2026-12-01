#!/usr/bin/env bash
set -euo pipefail

python3 -m venv "$RUNNER_TEMP/letopis-browser"
python="$RUNNER_TEMP/letopis-browser/bin/python"
"$python" -m pip install --disable-pip-version-check --only-binary=:all: \
  -r .github/scripts/browser-requirements.txt
export PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP/letopis-chromium"
"$python" -m playwright install --with-deps --only-shell chromium
printf 'PLAYWRIGHT_BROWSERS_PATH=%s\n' "$PLAYWRIGHT_BROWSERS_PATH" >> "$GITHUB_ENV"
