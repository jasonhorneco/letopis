"""Extract the exact version's human-readable release notes, or fail before publishing."""
import json
from pathlib import Path
import re
import sys

version = json.loads(Path("overlay/dist/public/version.json").read_text(encoding="utf-8"))["version"]
if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+(?:\.[0-9]+)?", version):
    sys.exit("Expected a clean numeric Letopis release version")
changelog = Path("CHANGELOG.md").read_text(encoding="utf-8")
sections = re.findall(r"^## " + re.escape(version) + r" - \d{4}-\d{2}-\d{2}\n(.*?)(?=^## |\Z)", changelog, re.M | re.S)
if len(sections) != 1 or not sections[0].strip():
    sys.exit(f"Add one nonempty CHANGELOG.md section for Letopis {version}")
print(sections[0].strip())
