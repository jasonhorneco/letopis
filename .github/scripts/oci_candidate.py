"""Inspect a single-platform OCI artifact and verify its Actions provenance."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import tarfile
import zipfile

REPO = 'jasonhorneco/letopis'
WORKFLOW = '.github/workflows/qualify-letopis-oci.yml'
ARTIFACT = 'letopis-qualified-oci'
MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
CONFIG = 'application/vnd.oci.image.config.v1+json'
LIMIT = 1024**3
HEX = r'[0-9a-f]{64}'
SHA = r'[0-9a-f]{40}'
DISPLAY_VERSION = r'(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){1,2}'
DISPLAY_LABEL = 'io.letopis.vault.version'


class Refused(ValueError):
    pass


def check(ok, message):
    if not ok:
        raise Refused(message)


def display_version(value):
    check(isinstance(value, str) and re.fullmatch(DISPLAY_VERSION, value), 'explicit clean Vault display version required')
    return value


def sha(path):
    with path.open('rb') as file:
        return 'sha256:' + hashlib.file_digest(file, 'sha256').hexdigest()


def json_file(path):
    check(path.stat().st_size <= 1024**2, 'oversized JSON')
    return json.loads(path.read_bytes())


def unpack(archive, output):
    check(archive.stat().st_size <= LIMIT, 'OCI tar too large')
    output.mkdir()
    files = set()
    total = 0
    with tarfile.open(archive, 'r:') as tar:
        for member in tar:
            name = member.name.removeprefix('./')
            if member.isdir() and name in ('.', '', 'blobs', 'blobs/sha256'):
                continue
            allowed = name in ('oci-layout', 'index.json') or re.fullmatch(f'blobs/sha256/{HEX}', name)
            check(member.isfile() and allowed and name not in files, 'invalid OCI tar entry')
            files.add(name)
            total += member.size
            check(total <= LIMIT and len(files) <= 1024, 'OCI tar exceeds extraction limits')
            path = output / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(member) as source, path.open('xb') as dest:
                shutil.copyfileobj(source, dest)
    return files


def inspect(layout, files, normalize=False):
    check(json_file(layout/'oci-layout') == {'imageLayoutVersion': '1.0.0'}, 'invalid OCI layout')
    index = json_file(layout/'index.json')
    items = index['manifests']
    check(index.get('schemaVersion') == 2 and len(items) == 1, 'expected one OCI image')
    referenced = {'oci-layout', 'index.json'}

    def blob(desc):
        digest = desc['digest']
        check(re.fullmatch('sha256:' + HEX, digest), 'invalid descriptor digest')
        name = 'blobs/sha256/' + digest[7:]
        check(name in files, 'missing OCI blob')
        path = layout / name
        check(path.stat().st_size == desc['size'] and sha(path) == digest, 'OCI descriptor mismatch')
        referenced.add(name)
        return path

    root = items[0]
    check(root['mediaType'] == MANIFEST, 'expected single-platform OCI image manifest')
    manifest = json_file(blob(root))
    check(manifest.get('schemaVersion') == 2 and manifest.get('mediaType') == MANIFEST
          and manifest['config']['mediaType'] == CONFIG, 'invalid OCI image manifest')
    cfg = json_file(blob(manifest['config']))
    check((cfg['os'], cfg['architecture']) == ('linux', 'amd64'), 'expected linux/amd64')
    for layer in manifest['layers']:
        check(layer['mediaType'] in ('application/vnd.oci.image.layer.v1.tar',
                                     'application/vnd.oci.image.layer.v1.tar+gzip',
                                     'application/vnd.oci.image.layer.v1.tar+zstd')
              and not layer.get('urls'), 'unapproved layer or external data')
        blob(layer)
    check(files == referenced, 'unexpected unreferenced OCI files')
    diff_ids = cfg['rootfs']['diff_ids']
    check(cfg['rootfs']['type'] == 'layers' and len(diff_ids) == len(manifest['layers'])
          and all(re.fullmatch('sha256:' + HEX, item) for item in diff_ids), 'invalid rootfs')
    annotation = 'org.opencontainers.image.ref.name'
    if normalize:
        # The layout catalog is not the image manifest. Name the Skopeo source
        # without rewriting any content-addressed bytes.
        root.setdefault('annotations', {})[annotation] = 'candidate'
        (layout/'index.json').write_text(json.dumps(index, separators=(',', ':')))
    else:
        check(root.get('annotations', {}).get(annotation) == 'candidate', 'invalid layout ref')
    labels = cfg.get('config', {}).get('Labels') or {}
    return {'digest': root['digest'], 'config': manifest['config']['digest'], 'diff_ids': diff_ids,
            'display_version': display_version(labels.get(DISPLAY_LABEL))}


def metadata(workflow, run, artifacts, commit, attempt=1):
    check(workflow.get('path') == WORKFLOW and workflow.get('state') == 'active'
          and workflow.get('id') == run.get('workflow_id'), 'unexpected qualification workflow')
    check(run.get('path') == WORKFLOW and run.get('event') == 'workflow_dispatch'
          and run.get('status') == 'completed' and run.get('conclusion') == 'success'
          and run.get('head_branch') == 'main' and run.get('run_attempt') == attempt
          and run.get('repository', {}).get('full_name') == REPO
          and run.get('head_repository', {}).get('full_name') == REPO, 'untrusted qualification run')
    check(run.get('head_sha') == commit, 'qualification is stale')
    candidates = [item for item in artifacts if item.get('name') == ARTIFACT]
    check(len(candidates) == 1, 'expected one candidate in the run-scoped artifact list')
    artifact = candidates[0]
    check(artifact.get('expired') is False and type(artifact.get('id')) is int and artifact['id'] > 0
          and re.fullmatch('sha256:' + HEX, artifact.get('digest') or ''), 'unavailable artifact or digest')
    return artifact


def verify(workflow, run, artifacts, artifact_id, archive, current, output):
    check(type(run.get('id')) is int and run['id'] > 0, 'invalid run ID')
    authority = metadata(workflow, run, artifacts, current['commit'])
    check(authority['id'] == artifact_id, 'wrong run artifact')
    check(archive.stat().st_size <= LIMIT and sha(archive) == authority['digest'], 'artifact ZIP digest mismatch')
    output.mkdir()
    with zipfile.ZipFile(archive) as zip_in:
        items = zip_in.infolist()
        check(len(items) == 2 and {i.filename for i in items} == {'candidate.tar', 'receipt.json'},
              'invalid artifact archive members')
        check(zip_in.getinfo('receipt.json').file_size <= 8192 and
              zip_in.getinfo('candidate.tar').file_size <= LIMIT, 'artifact members too large')
        for item in items:
            with zip_in.open(item) as source, (output/item.filename).open('xb') as dest:
                shutil.copyfileobj(source, dest)
    receipt = json_file(output/'receipt.json')
    fields = set(current) | {'run_id', 'attempt', 'digest', 'config', 'diff_ids', 'archive', 'display_version'}
    check(receipt.keys() == fields, 'invalid receipt fields')
    check(all(receipt.get(key) == value for key, value in current.items()), 'receipt source differs from current checkout')
    check(receipt.get('run_id') == run['id'] and receipt.get('attempt') == 1, 'receipt belongs to a different run')
    restore(output/'candidate.tar', output/'layout', receipt)
    return receipt


def restore(archive, layout, receipt):
    check(sha(archive) == receipt.get('archive'), 'OCI tar digest mismatch')
    image = inspect(layout, unpack(archive, layout))
    check(all(receipt.get(key) == value for key, value in image.items()), 'receipt image identity mismatch')


def package(archive, dest, commit, tree, version, run_id, vault_version):
    vault_version = display_version(vault_version)
    check(re.fullmatch(SHA, commit) and re.fullmatch(SHA, tree) and run_id > 0, 'invalid source identity')
    dest.mkdir()
    layout = dest/'layout'
    image = inspect(layout, unpack(archive, layout), normalize=True)
    check(image['display_version'] == vault_version, 'OCI label differs from requested Vault version')
    tar = dest/'candidate.tar'
    with tarfile.open(tar, 'x:') as out:
        for file in sorted(layout.rglob('*')):
            if file.is_file():
                out.add(file, file.relative_to(layout), recursive=False)
    data = {**image, 'commit': commit, 'tree': tree, 'version': version,
            'run_id': run_id, 'attempt': 1, 'archive': sha(tar)}
    (dest/'receipt.json').write_text(json.dumps(data, sort_keys=True) + '\n')
    shutil.rmtree(layout)


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='operation', required=True)
    pack = sub.add_parser('package')
    pack.add_argument('archive', type=Path)
    pack.add_argument('dest', type=Path)
    pack.add_argument('commit')
    pack.add_argument('tree')
    pack.add_argument('version')
    pack.add_argument('run_id', type=int)
    pack.add_argument('vault_version')
    validate = sub.add_parser('validate-version')
    validate.add_argument('value')
    smoke = sub.add_parser('restore')
    smoke.add_argument('archive', type=Path)
    smoke.add_argument('receipt', type=Path)
    smoke.add_argument('dest', type=Path)
    verify_cmd = sub.add_parser('verify')
    verify_cmd.add_argument('metadata', type=Path)
    verify_cmd.add_argument('archive', type=Path)
    verify_cmd.add_argument('dest', type=Path)
    args = parser.parse_args()
    if args.operation == 'package':
        package(args.archive, args.dest, args.commit, args.tree, args.version, args.run_id, args.vault_version)
    elif args.operation == 'validate-version':
        display_version(args.value)
    elif args.operation == 'restore':
        restore(args.archive, args.dest, json_file(args.receipt))
    else:
        data = json_file(args.metadata)
        result = verify(data['workflow'], data['run'], data['artifacts'], data['artifact_id'],
                        args.archive, data['current'], args.dest)
        print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    main()
