"""Offline verifier fixtures. Also emits the verified synthetic OCI layout."""
import gzip
import io
import json
import tarfile

from oci_candidate import CONFIG, DISPLAY_LABEL, MANIFEST, REPO, WORKFLOW, package, sha

commit, tree = '1'*40, '2'*40
current = dict(commit=commit, tree=tree, version='0.0.1')
workflow = dict(id=7, path=WORKFLOW, state='active')
run = dict(id=11, workflow_id=7, path=WORKFLOW, event='workflow_dispatch', status='completed',
           conclusion='success', head_branch='main', run_attempt=1, head_sha=commit,
           repository={'full_name': REPO}, head_repository={'full_name': REPO})
rootfs = io.BytesIO()
with tarfile.open(fileobj=rootfs, mode='w') as tar:
    info = tarfile.TarInfo('synthetic.txt')
    info.size = 3
    tar.addfile(info, io.BytesIO(b'oci'))


DUMMY_DISPLAY = '99.81'


def build(scratch, label=DUMMY_DISPLAY, requested=DUMMY_DISPLAY):
    layout = scratch/'generated'
    blobs = layout/'blobs/sha256'
    blobs.mkdir(parents=True)

    def add(bytes_, media):
        path = blobs/'temporary'
        path.write_bytes(bytes_)
        digest = sha(path)
        path.rename(blobs/digest[7:])
        return dict(digest=digest, size=len(bytes_), mediaType=media)

    layer = add(gzip.compress(rootfs.getvalue(), mtime=0), 'application/vnd.oci.image.layer.v1.tar+gzip')
    diff = scratch/'uncompressed'
    diff.write_bytes(rootfs.getvalue())
    config = add(json.dumps(dict(architecture='amd64', os='linux',
                                 config={'Labels': {DISPLAY_LABEL: label}} if label is not None else {},
                                 rootfs=dict(type='layers', diff_ids=[sha(diff)]))).encode(), CONFIG)
    manifest = add(json.dumps(dict(schemaVersion=2, mediaType=MANIFEST,
                                   config=config, layers=[layer])).encode(), MANIFEST)
    (layout/'index.json').write_text(json.dumps(dict(schemaVersion=2, manifests=[manifest])))
    (layout/'oci-layout').write_text('{"imageLayoutVersion":"1.0.0"}')
    build_tar = scratch/'build.tar'
    with tarfile.open(build_tar, 'w') as tar:
        tar.add(layout, arcname='.')
    package(build_tar, scratch/'qualified', commit, tree, current['version'], run['id'], requested)
    return manifest['digest']
