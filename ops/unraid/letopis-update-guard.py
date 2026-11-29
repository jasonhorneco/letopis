#!/usr/bin/python3
"""Install and test a scoped Letopis guard for Vault's Unraid Docker Update."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

TARGET = Path("/usr/local/emhttp/plugins/dynamix.docker.manager/scripts/update_container")
ORIGINAL = "845e0c56a030f66022f3d35210b58e78dc8135764a87b19feb11e1e23c59b211"
GUARD = r'''function letopisUpdateGuardApplies($name, $repository) {
  return $name === 'Letopis' && $repository === 'ghcr.io/jasonhorneco/letopis:vault';
}
function letopisWaitForCleanExit($details) {
  global $DockerClient;
  $id = $details['Id'] ?? '';
  if (!preg_match('/\A[0-9a-f]{64}\z/', $id)) return false;
  // The outer timeout only bounds the CLI wait. Docker must never force-kill
  // this container while it is writing the serialized world checkpoint.
  $lines = [];
  $code = 1;
  exec('/usr/bin/timeout 1200 /usr/bin/docker stop --timeout=-1 -- '.escapeshellarg($id).' 2>&1', $lines, $code);
  $stopped = $DockerClient->getContainerDetails($id);
  $state = $stopped['State'] ?? [];
  return $code === 0 && ($stopped['Id'] ?? '') === $id
    && ($state['Running'] ?? null) === false
    && ($state['ExitCode'] ?? null) === 0
    && ($state['OOMKilled'] ?? null) === false;
}
'''
ANCHOR = "function stopContainer_nchan($name) {"
CALL = "    stopContainer_nchan($Name);"
NEW_CALL = r'''    if (letopisUpdateGuardApplies($Name, $Repository)) {
      write("addLog\0Letopis: waiting for a clean world save before replacing the container.");
      if (!letopisWaitForCleanExit($oldContainerInfo)) {
        write("addLog\0Letopis did not stop cleanly. Update cancelled; the old container was not removed.");
        continue;
      }
      write("addLog\0Letopis stopped cleanly. Continuing the update.");
    } else {
      stopContainer_nchan($Name);
    }'''

def digest(data):
    return hashlib.sha256(data).hexdigest()

def render(original):
    text = original.decode("utf-8")
    if digest(original) != ORIGINAL or text.count(ANCHOR) != 1 or text.count(CALL) != 1:
        raise RuntimeError("Unrecognized native updater; no changes made")
    return text.replace(ANCHOR, GUARD + ANCHOR).replace(CALL, NEW_CALL).encode("utf-8")

def php_check(path):
    subprocess.run(["/usr/bin/php", "-d", "short_open_tag=1", "-l", str(path)], check=True)

def test_guard(patched):
    script = r'''<?php
function verify($ok) { if (!$ok) exit(99); }
function mockExec($cmd, &$out, &$code) {
  global $mockCode, $called, $id;
  $called++;
  verify($cmd === '/usr/bin/timeout 1200 /usr/bin/docker stop --timeout=-1 -- '.escapeshellarg($id).' 2>&1');
  $code = $mockCode;
}
class Client {
  public $details;
  public function getContainerDetails($id) { return $this->details; }
}
''' + GUARD.replace("  exec(", "  mockExec(") + r'''
$id = str_repeat('a',64);
$called = 0;
$mockCode = 0;
$DockerClient = new Client();
$DockerClient->details = ['Id'=>$id,'State'=>['ExitCode'=>0,'Running'=>false,'OOMKilled'=>false]];
verify(letopisUpdateGuardApplies('Letopis','ghcr.io/jasonhorneco/letopis:vault'));
verify(!letopisUpdateGuardApplies('Other','ghcr.io/jasonhorneco/letopis:vault'));
verify(!letopisUpdateGuardApplies('Letopis','example.com/other:latest'));
verify(!letopisWaitForCleanExit(['Id'=>'bad']) && $called===0);
verify(letopisWaitForCleanExit(['Id'=>$id]));
$mockCode = 124;
verify(!letopisWaitForCleanExit(['Id'=>$id]));
$mockCode = 0;
$DockerClient->details['State']['ExitCode'] = 137;
verify(!letopisWaitForCleanExit(['Id'=>$id]));
$DockerClient->details['State']['ExitCode'] = 0;
$DockerClient->details['State']['Running'] = true;
verify(!letopisWaitForCleanExit(['Id'=>$id]));
$DockerClient->details['State']['Running'] = false;
$DockerClient->details['State']['OOMKilled'] = true;
verify(!letopisWaitForCleanExit(['Id'=>$id]));
echo "Letopis guard cases passed\n";
'''
    subprocess.run(["/usr/bin/php"], input=script.encode(), check=True)
    assert patched.count(b"stopContainer_nchan($Name);") == 1
    assert patched.index(b"Update cancelled") < patched.index(b"if (empty($_GET['communityApplications'])) removeContainer_nchan")

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["check", "install", "restore"])
    args = parser.parse_args()
    current = TARGET.read_bytes()
    if digest(current) == ORIGINAL:
        original = current
    else:
        original = current.replace(GUARD.encode(), b"", 1).replace(NEW_CALL.encode(), CALL.encode(), 1)
        if render(original) != current:
            raise RuntimeError("Native updater is neither the expected original nor our patch; no changes made")
    patched = render(original)
    target_data = original if args.action == "restore" else patched
    test_guard(patched)
    original_stat = TARGET.stat()
    output_dir = None if args.action == "check" else TARGET.parent
    with tempfile.NamedTemporaryFile(dir=output_dir, prefix=".letopis-updater-", delete=False) as f:
        temp = Path(f.name)
        f.write(target_data)
    try:
        php_check(temp)
        if args.action != "check" and target_data != current:
            if TARGET.read_bytes() != current:
                raise RuntimeError("Native updater changed during checks; no changes made")
            os.chown(temp, original_stat.st_uid, original_stat.st_gid)
            os.chmod(temp, stat.S_IMODE(original_stat.st_mode))
            os.replace(temp, TARGET)
    finally:
        temp.unlink(missing_ok=True)
    print(f"{args.action}: {'active' if TARGET.read_bytes() == patched else 'not installed'}; planned SHA256 {digest(target_data)}")

if __name__ == "__main__":
    main()
