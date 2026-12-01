"""Verify a retained Actions OCI artifact, then adapt it to the Vault publisher."""
from dataclasses import dataclass
import json
from hashlib import sha256
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener

from oci_candidate import ARTIFACT, LIMIT, REPO, WORKFLOW, Refused as CandidateRefused, display_version, json_file, metadata, restore, verify
from promote_source import (
    COMMIT, DIGEST, MAIN, VERSION, NoRedirect, Receipt, Refused, Registry, current_main,
    github, login, promote, require,
)

READ_API = f'https://api.github.com/repos/{REPO}/'
MIGRATION = 'protected-main-exclusive-oci-writer-v1'


def positive_id(value):
    require(isinstance(value, str) and re.fullmatch(r'[1-9][0-9]{0,18}', value), 'invalid Actions ID')
    return int(value)


def action_context(env):
    require(env.get('GITHUB_REPOSITORY') == REPO and env.get('GITHUB_REF') == MAIN
            and env.get('GITHUB_EVENT_NAME') == 'workflow_dispatch'
            and env.get('GITHUB_RUN_ATTEMPT') == '1', 'requires a fresh manual dispatch from fork main')
    return positive_id(env.get('APPROVED_RUN')), positive_id(env.get('APPROVED_ARTIFACT'))


def header_fingerprint(receipt, artifact_id):
    return json.dumps({'artifact_id': artifact_id, **receipt}, sort_keys=True, separators=(',', ':'))


def signed_url(value):
    url = urlsplit(value)
    host = url.hostname or ''
    require(url.scheme == 'https' and not url.username and not url.password
            and url.port in (None, 443) and not url.fragment
            and host.endswith(('.blob.core.windows.net', '.actions.githubusercontent.com')),
            'unexpected artifact redirect origin')
    return value


class ArtifactAPI:
    def __init__(self, token, opener=None):
        require(token, 'Actions read token missing')
        self.token = token
        self.opener = opener or build_opener(NoRedirect())

    def request(self, path):
        return Request(READ_API + path, headers={
            'Authorization': 'Bearer ' + self.token,
            'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
        })

    def json(self, path):
        with self.opener.open(self.request(path), timeout=25) as response:
            raw = response.read(1024**2 + 1)
        require(len(raw) <= 1024**2, 'oversized Actions metadata')
        return json.loads(raw)

    def download(self, artifact_id, dest):
        path = f'actions/artifacts/{artifact_id}/zip'
        try:
            with self.opener.open(self.request(path), timeout=25):
                require(False, 'expected signed artifact redirect')
        except HTTPError as error:
            with error:
                require(error.code == 302, 'Actions artifact download did not redirect')
                url = signed_url(error.headers.get('Location') or '')
        # A new request intentionally carries no GitHub authorization header.
        deadline = time.monotonic() + 180
        with self.opener.open(Request(url), timeout=20) as response, dest.open('xb') as output:
            if response.headers.get('Content-Length'):
                require(int(response.headers['Content-Length']) <= LIMIT, 'oversized artifact')
            total = 0
            while chunk := response.read(1024**2):
                total += len(chunk)
                require(total <= LIMIT and time.monotonic() < deadline, 'artifact exceeds download bounds')
                output.write(chunk)


def verify_current(api, current):
    ref = api.json('git/ref/heads/main').get('object', {})
    require(ref.get('type') == 'commit' and ref.get('sha') == current['commit'], 'dispatch is stale')
    commit = api.json('git/commits/' + current['commit'])
    require(commit.get('sha') == current['commit'] and commit.get('tree', {}).get('sha') == current['tree'],
            'GitHub source tree differs from checkout')


def fetch_verified(api, ids, current, work):
    run_id, artifact_id = ids
    verify_current(api, current)
    workflow = api.json('actions/workflows/' + Path(WORKFLOW).name)
    run = api.json(f'actions/runs/{run_id}')
    require(run.get('id') == run_id, 'wrong Actions run')
    listing = api.json(f'actions/runs/{run_id}/artifacts?name={ARTIFACT}&per_page=100')
    items = listing['artifacts']
    require(listing.get('total_count') == len(items) == 1, 'expected one complete run artifact record')
    item = items[0]
    require(item.get('id') == artifact_id and type(item.get('size_in_bytes')) is int
            and 0 < item['size_in_bytes'] <= LIMIT, 'wrong or oversized Actions artifact')
    # Reject untrusted or stale runs before opening the ZIP download.
    metadata(workflow, run, items, current['commit'])
    archive = work/'original.zip'
    api.download(artifact_id, archive)
    receipt = verify(workflow, run, items, artifact_id, archive, current, work/'verified')
    verify_current(api, current)
    return receipt


@dataclass(frozen=True)
class ArtifactRelease(Receipt):
    package_version: str
    run_id: int
    artifact_id: int

    @property
    def body(self):
        evidence = {'source_commit': self.commit, 'source_tree': self.tree, 'display_version': self.version,
                    'package_version': self.package_version, 'run_id': self.run_id, 'artifact_id': self.artifact_id,
                    'image': f'ghcr.io/{REPO}@{self.digest}'}
        return 'Verified Letopis OCI artifact\n\n```json\n' + json.dumps(evidence, sort_keys=True, indent=2) + '\n```'


def approve(raw, candidate, ids):
    require(len(raw) <= 2000, 'approval too large')
    data = json.loads(raw)
    require(isinstance(data, dict) and set(data) == {'run_id', 'artifact_id', 'commit', 'tree', 'digest',
                                                   'previous', 'display_version'}, 'missing exact owner approval')
    run_id, artifact_id = ids
    for key, value in {'run_id': str(run_id), 'artifact_id': str(artifact_id), 'commit': candidate['commit'],
                       'tree': candidate['tree'], 'digest': candidate['digest']}.items():
        require(data.get(key) == value, 'owner approval differs from verified candidate')
    require(isinstance(data['previous'], str) and re.fullmatch(DIGEST, data['previous']), 'invalid channel preimage')
    try:
        version = display_version(data['display_version'])
    except CandidateRefused as error:
        raise Refused(str(error)) from None
    require(version == candidate.get('display_version'), 'approved Vault version differs from qualified image')
    return ArtifactRelease(candidate['commit'], candidate['tree'], candidate['digest'], data['previous'],
                           version, candidate['version'], run_id, artifact_id)


class LayoutRegistry(Registry):
    def __init__(self, layout, auth):
        super().__init__(None, auth)
        self.source = f'oci:{layout}:candidate'

    def digest(self, ref, missing=False):
        if ref != self.source:
            return super().digest(ref, missing)
        raw = subprocess.check_output(['skopeo', 'inspect', '--raw', self.source], timeout=40)
        return 'sha256:' + sha256(raw).hexdigest()

    def copy(self, source, target):
        if source != self.source:
            return super().copy(source, target)
        result = subprocess.run(['skopeo', 'copy', '--all', '--preserve-digests', '--dest-authfile',
                                 self.prod_auth, source, 'docker://' + target],
                                capture_output=True, timeout=600)
        require(result.returncode == 0, 'OCI upload failed; verify immutable tag before retry')


def checkout(env):
    def git(*args):
        return subprocess.check_output(['git', *args], text=True, timeout=15).strip()
    commit = git('rev-parse', 'HEAD')
    tree = git('rev-parse', 'HEAD^{tree}')
    require(commit == env.get('GITHUB_SHA') and re.fullmatch(COMMIT, commit)
            and re.fullmatch(COMMIT, tree), 'checkout identity differs from dispatch')
    require(not git('status', '--porcelain', '--untracked-files=no'), 'dirty checkout')
    version = json_file(Path('package.json'))['version']
    require(re.fullmatch(VERSION, version), 'invalid upstream package version')
    return {'commit': commit, 'tree': tree, 'version': version}


def matches_preflight(receipt, ids, expected):
    require(header_fingerprint(receipt, ids[1]) == expected, 'approved job differs from read-only preflight')


def prepare_publish(env, ids, current, work, api, registry):
    candidate = json_file(work/'verified/receipt.json')
    require(all(candidate.get(k) == v for k, v in current.items()) and candidate.get('run_id') == ids[0]
            and candidate.get('attempt') == 1, 'local verified handoff differs from checkout')
    matches_preflight(candidate, ids, env.get('PREFLIGHT'))
    approval = approve(env.get('VAULT_OCI_APPROVAL', ''), candidate, ids)
    # Open a fresh output and rehash all bytes before the first registry login.
    layout = work/'publish-layout'
    restore(work/'verified/candidate.tar', layout, candidate)
    verify_current(api, current)
    destination = registry(layout)
    require(destination.digest(destination.source) == approval.digest, 'Skopeo sees a different OCI manifest')
    return approval, destination


def main(action):
    env = os.environ
    ids = action_context(env)
    current = checkout(env)
    work = Path(env['RUNNER_TEMP'])/'letopis-oci-verified'
    api = ArtifactAPI(env.get('GH_ACTIONS_TOKEN', ''))
    if action in ('preflight', 'refetch'):
        work.mkdir(mode=0o700)
        candidate = fetch_verified(api, ids, current, work)
        fingerprint = header_fingerprint(candidate, ids[1])
        if action == 'preflight':
            with open(env['GITHUB_OUTPUT'], 'a') as out:
                print('receipt=' + fingerprint, file=out)
            with open(env['GITHUB_STEP_SUMMARY'], 'a') as summary:
                print('Verified candidate\n\n```json\n' + fingerprint + '\n```', file=summary)
        else:
            matches_preflight(candidate, ids, env.get('PREFLIGHT'))
        return

    require(action == 'publish' and env.get('VAULT_MIGRATION') == MIGRATION,
            'production OCI migration approval absent')
    with tempfile.TemporaryDirectory() as temp:
        auth = str(Path(temp)/'docker-auth.json')
        approval, registry = prepare_publish(env, ids, current, work, api, lambda path: LayoutRegistry(path, auth))
        token = env.get('GH_PUBLISH_TOKEN', '')
        require(token, 'approved publisher token missing')
        release_api = github(token)
        current_main(release_api, approval)
        login(auth, env['GITHUB_ACTOR'], token)
        print(promote(release_api, registry, approval, source=registry.source))


if __name__ == '__main__':
    try:
        main(sys.argv[1])
    except (Refused, CandidateRefused) as error:
        raise SystemExit(str(error)) from None
    except Exception:
        # Signed artifact URLs, HTTP errors and subprocess argument details are sensitive.
        raise SystemExit('OCI bridge refused or failed. If publishing began, reconcile registry and release before retry.') from None
