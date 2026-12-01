import copy
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
import zipfile

from oci_bridge_fixture import DUMMY_DISPLAY, build, current, run, workflow
from oci_candidate import ARTIFACT, Refused as CandidateRefused, display_version, sha
import publish_oci as bridge
from promote_source import Refused, PRODUCTION, promote
import test_promote_source as existing


class ArtifactTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        build(self.root)
        self.archive = self.root/'fixture.zip'
        with zipfile.ZipFile(self.archive, 'w') as zip_out:
            for path in (self.root/'qualified').iterdir():
                zip_out.write(path, path.name)
        self.ids = (run['id'], 17)
        self.responses = {
            'git/ref/heads/main': {'object': {'type': 'commit', 'sha': current['commit']}},
            'git/commits/' + current['commit']: {'sha': current['commit'], 'tree': {'sha': current['tree']}},
            'actions/workflows/' + Path(bridge.WORKFLOW).name: copy.deepcopy(workflow),
            f'actions/runs/{run["id"]}': copy.deepcopy(run),
            f'actions/runs/{run["id"]}/artifacts?name={ARTIFACT}&per_page=100': {
                'total_count': 1, 'artifacts': [{'id': 17, 'name': ARTIFACT, 'expired': False,
                    'digest': sha(self.archive), 'size_in_bytes': self.archive.stat().st_size}]},
        }
        self.api = Mock()
        self.api.json.side_effect = self.responses.__getitem__
        self.api.download.side_effect = lambda _, dest: dest.write_bytes(self.archive.read_bytes())

    def fetch(self):
        return bridge.fetch_verified(self.api, self.ids, current, self.root)

    def approval(self, receipt):
        return {'run_id': str(self.ids[0]), 'artifact_id': str(self.ids[1]), 'commit': receipt['commit'],
                'tree': receipt['tree'], 'digest': receipt['digest'], 'previous': 'sha256:' + 'a'*64,
                'display_version': DUMMY_DISPLAY}  # dummy fixture label only

    def test_verified_handoff_and_release_label_is_separate(self):
        receipt = self.fetch()
        registry = Mock(source='oci:verified:candidate')
        registry.digest.return_value = receipt['digest']
        env = {'PREFLIGHT': bridge.header_fingerprint(receipt, 17),
               'VAULT_OCI_APPROVAL': json.dumps(self.approval(receipt))}
        release, output = bridge.prepare_publish(env, self.ids, current, self.root, self.api, lambda _: registry)
        self.assertIs(output, registry)
        self.assertEqual(release.tag, 'v99.81')
        self.assertEqual(release.package_version, current['version'])
        self.assertIn('"artifact_id": 17', release.body)
        registry.digest.assert_called_once_with(registry.source)

    def test_wrong_run_wrong_artifact_and_stale_ref_rejected_before_download(self):
        run_key = f'actions/runs/{run["id"]}'
        for field, bad in [('id', 999), ('head_sha', '3'*40), ('run_attempt', 2)]:
            with self.subTest(field=field):
                self.responses[run_key][field] = bad
                with self.assertRaises(ValueError if field != 'id' else Refused):
                    self.fetch()
                self.responses[run_key][field] = run[field]
        self.ids = (run['id'], 18)
        with self.assertRaisesRegex(Refused, 'wrong or oversized'):
            self.fetch()
        self.api.download.assert_not_called()

    def test_zip_tamper(self):
        self.archive.write_bytes(self.archive.read_bytes() + b'tamper')
        with self.assertRaisesRegex(ValueError, 'digest mismatch'):
            self.fetch()

    def test_approval_or_fingerprint_mismatch_cannot_reach_registry(self):
        receipt = self.fetch()
        approved = self.approval(receipt)
        env = {'PREFLIGHT': bridge.header_fingerprint(receipt, 17), 'VAULT_OCI_APPROVAL': json.dumps(approved)}
        target = Mock()
        for changed in ({**env, 'PREFLIGHT': '{}'}, {**env, 'VAULT_OCI_APPROVAL': '{}'},
                        {**env, 'VAULT_OCI_APPROVAL': json.dumps({**approved, 'artifact_id': '99'})},
                        {**env, 'VAULT_OCI_APPROVAL': json.dumps({**approved, 'display_version': ''})}):
            with self.assertRaises(Refused):
                bridge.prepare_publish(changed, self.ids, current, self.root, self.api, target)
        target.assert_not_called()

    def test_missing_malformed_and_mismatched_version_rejected(self):
        receipt = self.fetch()
        approved = self.approval(receipt)
        for invalid in (None, '', 'v99.81', '99.081', '99.81\n', '99.81-rc1', '99.82'):
            with self.subTest(invalid=invalid), self.assertRaises(Refused):
                bridge.approve(json.dumps({**approved, 'display_version': invalid}), receipt, self.ids)
        approved.pop('display_version')
        with self.assertRaisesRegex(Refused, 'missing exact owner approval'):
            bridge.approve(json.dumps(approved), receipt, self.ids)

    def test_oci_image_label_is_required_and_matches_request(self):
        for label, requested in ((None, DUMMY_DISPLAY), ('v99.81', DUMMY_DISPLAY),
                                 ('99.82', DUMMY_DISPLAY), (DUMMY_DISPLAY, '')):
            with tempfile.TemporaryDirectory() as tmp, self.subTest(label=label, requested=requested):
                with self.assertRaises(CandidateRefused):
                    build(Path(tmp), label, requested)
        self.assertEqual(display_version('99.100'), '99.100')

    def test_rehashed_receipt_cannot_change_image_version(self):
        root = self.root/'qualified'
        original = json.loads((root/'receipt.json').read_bytes())
        listing = next(v for key, v in self.responses.items() if '/artifacts?' in key)
        for label in (None, '99.82'):
            receipt = {**original, 'display_version': label}
            if label is None:
                receipt.pop('display_version')
            with zipfile.ZipFile(self.archive, 'w') as archive:
                archive.write(root/'candidate.tar', 'candidate.tar')
                archive.writestr('receipt.json', json.dumps(receipt))
            record = listing['artifacts'][0]
            record.update(digest=sha(self.archive), size_in_bytes=self.archive.stat().st_size)
            with tempfile.TemporaryDirectory() as tmp, self.assertRaises(CandidateRefused):
                bridge.fetch_verified(self.api, self.ids, current, Path(tmp))

    def test_changed_main_blocks_before_registry(self):
        receipt = self.fetch()
        self.responses['git/ref/heads/main']['object']['sha'] = '3'*40
        env = {'PREFLIGHT': bridge.header_fingerprint(receipt, 17),
               'VAULT_OCI_APPROVAL': json.dumps(self.approval(receipt))}
        target = Mock()
        with self.assertRaisesRegex(Refused, 'dispatch is stale'):
            bridge.prepare_publish(env, self.ids, current, self.root, self.api, target)
        target.assert_not_called()

    @patch('publish_oci.subprocess.run')
    def test_preserving_copy_uses_original_layout(self, sub):
        sub.return_value = Mock(returncode=0)
        registry = bridge.LayoutRegistry('/tmp/verified/layout', '/tmp/auth')
        registry.copy(registry.source, PRODUCTION + ':vault-v99.81')
        self.assertEqual(sub.call_args.args[0], [
            'skopeo', 'copy', '--all', '--preserve-digests', '--dest-authfile', '/tmp/auth',
            'oci:/tmp/verified/layout:candidate', 'docker://' + PRODUCTION + ':vault-v99.81',
        ])

    def test_redirect_gets_no_token(self):
        url = 'https://test.blob.core.windows.net/private/test?signature=dummy'
        opener = Mock()
        content = io.BytesIO(b'ZIP')
        content.headers = {'Content-Length': '3'}
        opener.open.side_effect = [HTTPError('https://api.github.com', 302, 'redirect',
                                           {'Location': url}, io.BytesIO()), content]
        bridge.ArtifactAPI('dummy-test-token', opener).download(17, self.root/'download')
        api_request, signed_request = [call.args[0] for call in opener.open.call_args_list]
        self.assertEqual(api_request.get_header('Authorization'), 'Bearer dummy-test-token')
        self.assertEqual(signed_request.full_url, url)
        self.assertIsNone(signed_request.get_header('Authorization'))
        self.assertEqual((self.root/'download').read_bytes(), b'ZIP')
        for outside in ['http://test.blob.core.windows.net/path', 'https://private.example/path',
                        'https://user@test.blob.core.windows.net/path']:
            with self.assertRaises(Refused):
                bridge.signed_url(outside)

    def test_original_layout_flows_through_existing_release_order(self):
        case = existing.PromotionTest()
        case.setUp()
        source = 'oci:/tmp/verified/layout:candidate'
        candidate = bridge.ArtifactRelease(existing.RECEIPT.commit, existing.RECEIPT.tree,
                                           existing.GOOD, existing.OLD, '3.0.0', '9.0.0', 11, 17)
        case.state[source] = existing.GOOD
        promote(case.api, case.registry, candidate, source=source)
        self.assertEqual(case.track, [('copy', candidate.image_tag), ('write release',),
                                     ('verify release',), ('copy', existing.VAULT)])
        self.assertEqual(case.registry.copy.call_args_list[0].args, (source, candidate.image_tag))
        case.track.clear()
        promote(case.api, case.registry, candidate, source=source)
        self.assertEqual(case.track, [('verify release',)])

    def test_workflow_context_is_manual_first_attempt(self):
        env = {'GITHUB_REPOSITORY': bridge.REPO, 'GITHUB_REF': bridge.MAIN,
               'GITHUB_EVENT_NAME': 'workflow_dispatch', 'GITHUB_RUN_ATTEMPT': '1',
               'APPROVED_RUN': '11', 'APPROVED_ARTIFACT': '17'}
        self.assertEqual(bridge.action_context(env), (11, 17))
        for bad in ({'GITHUB_RUN_ATTEMPT': '2'}, {'GITHUB_EVENT_NAME': 'push'},
                    {'APPROVED_ARTIFACT': '17?x=1'}):
            with self.assertRaises(Refused):
                bridge.action_context({**env, **bad})


if __name__ == '__main__':
    unittest.main()
