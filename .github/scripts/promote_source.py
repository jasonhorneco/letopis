"""Publish only the independently qualified OCI digest for protected main."""
import hashlib
import json
import os
import re
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

REPO = 'jasonhorneco/letopis'
PRODUCTION = f'ghcr.io/{REPO}'
STAGING = PRODUCTION + '-candidates'
MAIN = 'refs/heads/main'
COMMIT = r'[0-9a-f]{40}'
DIGEST = r'sha256:[0-9a-f]{64}'
VERSION = r'(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}'
MIGRATION = 'protected-main-exclusive-vault-writer-v1'


class Refused(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Refused(reason)


@dataclass(frozen=True)
class Receipt:
    commit: str
    tree: str
    digest: str
    previous: str
    version: str

    @classmethod
    def parse(cls, raw):
        data = json.loads(raw) if len(raw) <= 2000 else None
        fields = dict(commit=COMMIT, tree=COMMIT, digest=DIGEST, previous=DIGEST, version=VERSION)
        require(isinstance(data, dict) and data.keys() == fields.keys(), 'invalid receipt fields')
        for field, pattern in fields.items():
            value = data[field]
            require(isinstance(value, str) and re.fullmatch(pattern, value), f'invalid receipt {field}')
        return cls(**data)

    @property
    def tag(self):
        return 'v' + self.version

    @property
    def image_tag(self):
        return PRODUCTION + ':vault-' + self.tag

    @property
    def body(self):
        evidence = {'source_commit': self.commit, 'source_tree': self.tree,
                    'image': f'{PRODUCTION}@{self.digest}'}
        return 'Verified Letopis source image\n\n```json\n' + json.dumps(evidence, sort_keys=True, indent=2) + '\n```'


def current_main(api, receipt):
    head = api('git/ref/heads/main') or {}
    target = head.get('object', {})
    require(target.get('type') == 'commit' and target.get('sha') == receipt.commit,
            'receipt is stale or main could not be verified')


def release_tag_commit(api, tag):
    ref = api('git/ref/tags/' + tag)
    if ref is None:
        return None
    link = ref['object']
    for _ in range(4):
        sha = link['sha']
        require(re.fullmatch(COMMIT, sha), 'invalid Git tag object')
        if link['type'] == 'commit':
            return sha
        require(link['type'] == 'tag', 'unexpected Git tag object')
        resolved = api('git/tags/' + sha)
        require(resolved, 'missing annotated Git tag')
        link = resolved['object']
    raise Refused('too many annotated tag levels')


def verify_release(api, receipt):
    release = api('releases/tags/' + receipt.tag)
    require(release and release.get('tag_name') == receipt.tag and release.get('body') == receipt.body
            and release.get('draft') is False and release.get('prerelease') is False
            and release.get('immutable') is True,
            'published immutable release receipt missing or different')
    require(release_tag_commit(api, receipt.tag) == receipt.commit, 'release tag points to a different commit')


def promote(api, registry, receipt, *, source=None):
    current_main(api, receipt)
    moving = PRODUCTION + ':vault'
    previous = registry.digest(moving)
    require(previous in (receipt.previous, receipt.digest), 'moving tag does not match approved preimage')
    versioned = registry.digest(receipt.image_tag, missing=True)
    require(versioned in (None, receipt.digest), 'versioned image already names a different digest')
    if previous == receipt.digest:
        require(versioned == receipt.digest, 'current channel has no matching versioned image')
        verify_release(api, receipt)
        return 'Promotion already verified'

    tag_commit = release_tag_commit(api, receipt.tag)
    require(tag_commit in (None, receipt.commit), 'version Git tag already names a different commit')
    if api('releases/tags/' + receipt.tag) is not None:
        verify_release(api, receipt)

    if source is None:
        source = f'{STAGING}@{receipt.digest}'
    require(registry.digest(source) == receipt.digest, 'source digest differs from qualified receipt')
    if versioned is None:
        registry.copy(source, receipt.image_tag)
    require(registry.digest(receipt.image_tag) == receipt.digest, 'versioned image digest mismatch')

    current_main(api, receipt)
    if api('releases/tags/' + receipt.tag) is None:
        api('releases', {'tag_name': receipt.tag, 'target_commitish': receipt.commit,
                         'name': 'Letopis ' + receipt.version, 'body': receipt.body,
                         'draft': False, 'prerelease': False, 'make_latest': 'false'})
    verify_release(api, receipt)

    current_main(api, receipt)
    require(registry.digest(receipt.image_tag) == receipt.digest, 'versioned image changed during verification')
    require(registry.digest(moving) == receipt.previous, 'moving tag changed during verification')
    registry.copy(f'{PRODUCTION}@{receipt.digest}', moving)
    require(registry.digest(moving) == receipt.digest, 'ambiguous promotion: reconcile :vault before retry')
    return 'Verified :vault at ' + receipt.digest


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def github(token):
    opener = build_opener(NoRedirect())

    def call(path, data=None):
        request = Request(f'https://api.github.com/repos/{REPO}/{path}',
                          data=None if data is None else json.dumps(data).encode(),
                          headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json',
                                   'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28'})
        try:
            with opener.open(request, timeout=30) as response:
                return json.load(response)
        except HTTPError as error:
            if data is None and error.code == 404:
                return None
            raise Refused(f'GitHub API returned {error.code}') from None

    return call


class Registry:
    def __init__(self, stage_auth, prod_auth):
        self.stage_auth = stage_auth
        self.prod_auth = prod_auth

    def auth(self, ref):
        return self.stage_auth if ref.startswith(STAGING + '@') else self.prod_auth

    def digest(self, ref, missing=False):
        response = subprocess.run(['skopeo', 'inspect', '--raw', '--authfile', self.auth(ref), 'docker://' + ref],
                                  capture_output=True, timeout=40)
        if response.returncode:
            if missing and b'manifest unknown' in response.stderr.lower():
                return None
            raise Refused('registry inspection failed')
        return 'sha256:' + hashlib.sha256(response.stdout).hexdigest()

    def copy(self, source, target):
        response = subprocess.run(['skopeo', 'copy', '--all', '--preserve-digests',
                                   '--src-authfile', self.auth(source), '--dest-authfile', self.prod_auth,
                                   'docker://' + source, 'docker://' + target],
                                  capture_output=True, timeout=600)
        require(response.returncode == 0, 'registry copy failed or uncertain; reconcile before retry')


def login(authfile, user, token):
    response = subprocess.run(['skopeo', 'login', '--authfile', authfile, '--username', user,
                               '--password-stdin', 'ghcr.io'], input=token + '\n',
                              text=True, capture_output=True, timeout=40)
    require(response.returncode == 0, 'registry authentication failed')


def admission(env, git, package_version):
    require(env.get('GITHUB_REPOSITORY') == REPO and env.get('GITHUB_REF') == MAIN
            and env.get('GITHUB_EVENT_NAME') == 'workflow_dispatch', 'requires manual dispatch on main of the source fork')
    require(env.get('VAULT_MIGRATION') == MIGRATION, 'owner migration attestation missing')
    receipt = Receipt.parse(env.get('VAULT_RECEIPT', ''))
    require(env.get('GITHUB_SHA') == receipt.commit == git('HEAD'), 'checkout or dispatch commit mismatch')
    require(receipt.tree == git('HEAD^{tree}') and receipt.version == package_version, 'tree or package version mismatch')
    for name in ('GH_RELEASE_TOKEN', 'VAULT_STAGING_USER', 'VAULT_STAGING_READ', 'VAULT_PUBLISH_USER', 'VAULT_PUBLISH_TOKEN'):
        require(env.get(name), f'{name} is missing')
    for name in ('VAULT_STAGING_USER', 'VAULT_PUBLISH_USER'):
        require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,38}', env[name]), f'invalid {name}')
    require(env['VAULT_STAGING_USER'] != env['VAULT_PUBLISH_USER']
            and env['VAULT_STAGING_READ'] != env['VAULT_PUBLISH_TOKEN'], 'registry identities must differ')
    return receipt


def main():
    def git(ref):
        return subprocess.check_output(['git', 'rev-parse', ref], text=True, timeout=15).strip()

    receipt = admission(os.environ, git, json.loads(Path('package.json').read_bytes())['version'])
    require(not subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=no'],
                                        text=True, timeout=15).strip(), 'checkout differs from receipt')
    api = github(os.environ['GH_RELEASE_TOKEN'])
    current_main(api, receipt)
    with tempfile.TemporaryDirectory() as temp:
        stage_auth, prod_auth = str(Path(temp, 'staging.json')), str(Path(temp, 'production.json'))
        login(stage_auth, os.environ['VAULT_STAGING_USER'], os.environ['VAULT_STAGING_READ'])
        login(prod_auth, os.environ['VAULT_PUBLISH_USER'], os.environ['VAULT_PUBLISH_TOKEN'])
        print(promote(api, Registry(stage_auth, prod_auth), receipt))


if __name__ == '__main__':
    try:
        main()
    except Refused as error:
        raise SystemExit(str(error)) from None
    except (ValueError, KeyError, OSError, subprocess.SubprocessError):
        raise SystemExit('Promotion failed or uncertain; verify :vault before retry') from None
