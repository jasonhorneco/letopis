import json
import unittest
from dataclasses import asdict, replace
from unittest.mock import Mock, patch

from promote_source import MAIN, MIGRATION, PRODUCTION, REPO, STAGING, Receipt, Refused, Registry, admission, promote

MANIFEST = b'{"schemaVersion":2}'
GOOD = 'sha256:' + 'a'*64
OLD = 'sha256:' + 'b'*64
OTHER = 'sha256:' + 'c'*64
RECEIPT = Receipt('1'*40, '2'*40, GOOD, OLD, '3.0.0')
VAULT = PRODUCTION + ':vault'


class PromotionTest(unittest.TestCase):
    def setUp(self):
        self.receipt = RECEIPT
        self.track = []
        self.registry = Mock()
        self.state = {VAULT: OLD, STAGING + '@' + GOOD: GOOD}
        self.registry.digest.side_effect = self.digest
        self.registry.copy.side_effect = self.copy
        self.head = RECEIPT.commit
        self.release = None
        self.tag = None
        self.fail_release = False
        self.immutable = True

    def digest(self, image, missing=False):
        if image not in self.state and not missing:
            raise Refused('registry read failed')
        return self.state.get(image)

    def copy(self, source, target):
        self.track.append(('copy', target))
        self.state[target] = self.state[source]
        if target == RECEIPT.image_tag:
            self.state[PRODUCTION + '@' + self.state[source]] = self.state[source]

    def api(self, path, data=None):
        if path == 'git/ref/heads/main':
            return {'object': {'type': 'commit', 'sha': self.head}}
        if path == 'releases/tags/' + RECEIPT.tag:
            if self.release:
                self.track.append(('verify release',))
            return self.release
        if path == 'git/ref/tags/' + RECEIPT.tag:
            return {'object': {'type': 'commit', 'sha': self.tag}} if self.tag else None
        if path == 'releases':
            self.track.append(('write release',))
            if self.fail_release:
                raise Refused('simulated API failure')
            self.tag = data['target_commitish']
            self.release = {**data, 'immutable': self.immutable}
            return self.release
        raise AssertionError(path)

    def assert_stopped(self):
        with self.assertRaises(Refused):
            promote(self.api, self.registry, self.receipt)
        self.assertEqual(self.state[VAULT], OLD)
        self.assertNotIn(('copy', VAULT), self.track)

    def test_release_first_and_exact_digest(self):
        promote(self.api, self.registry, self.receipt)
        self.assertEqual(self.state[VAULT], GOOD)
        self.assertEqual(self.track, [('copy', RECEIPT.image_tag), ('write release',),
                                      ('verify release',), ('copy', VAULT)])
        self.registry.copy.assert_called_with(PRODUCTION + '@' + GOOD, VAULT)
        self.track.clear()
        promote(self.api, self.registry, self.receipt)
        self.assertEqual(self.track, [('verify release',)])

    def test_release_write_failure_then_resume_without_overwriting_version(self):
        self.fail_release = True
        self.assert_stopped()
        self.fail_release = False
        self.track.clear()
        promote(self.api, self.registry, self.receipt)
        self.assertNotIn(('copy', RECEIPT.image_tag), self.track)
        self.assertEqual(self.state[VAULT], GOOD)

    def test_release_must_be_immutable(self):
        self.immutable = False
        self.assert_stopped()

    def test_existing_version_collision(self):
        self.state[RECEIPT.image_tag] = OTHER
        self.assert_stopped()
        self.assertEqual(self.track, [])

    def test_existing_release_collision(self):
        self.release = {'tag_name': RECEIPT.tag, 'body': 'other', 'immutable': True,
                        'draft': False, 'prerelease': False}
        self.assert_stopped()
        self.assertTrue(self.track)
        self.assertTrue(all(event == ('verify release',) for event in self.track))

    def test_existing_git_tag_collision(self):
        self.tag = '3'*40
        self.assert_stopped()
        self.assertEqual(self.track, [])

    def test_digest_mismatch(self):
        self.state[STAGING + '@' + GOOD] = OTHER
        self.assert_stopped()
        self.assertEqual(self.track, [])

    def test_versioned_readback_mismatch(self):
        def wrong_copy(source, target):
            self.copy(source, target)
            self.state[target] = OTHER
        self.registry.copy.side_effect = wrong_copy
        self.assert_stopped()
        self.assertNotIn(('write release',), self.track)

    def test_stale_dispatch_or_wrong_preimage(self):
        self.head = '3'*40
        self.assert_stopped()
        self.head = RECEIPT.commit
        self.receipt = replace(RECEIPT, previous=OTHER)
        self.assert_stopped()
        self.assertEqual(self.track, [])

    def test_main_advances_during_release(self):
        def moving_head(path, data=None):
            result = self.api(path, data)
            if path == 'releases':
                self.head = '3'*40
            return result
        with self.assertRaisesRegex(Refused, 'stale'):
            promote(moving_head, self.registry, self.receipt)
        self.assertEqual(self.state[VAULT], OLD)

    def test_moving_tag_changes_during_release(self):
        def concurrent_writer(path, data=None):
            result = self.api(path, data)
            if path == 'releases':
                self.state[VAULT] = OTHER
            return result
        with self.assertRaisesRegex(Refused, 'changed during'):
            promote(concurrent_writer, self.registry, self.receipt)
        self.assertEqual(self.state[VAULT], OTHER)
        self.assertNotIn(('copy', VAULT), self.track)

    def test_version_tag_changes_during_release(self):
        def concurrent_writer(path, data=None):
            result = self.api(path, data)
            if path == 'releases':
                self.state[RECEIPT.image_tag] = OTHER
            return result
        with self.assertRaisesRegex(Refused, 'versioned image changed'):
            promote(concurrent_writer, self.registry, self.receipt)
        self.assertEqual(self.state[VAULT], OLD)
        self.assertNotIn(('copy', VAULT), self.track)

    def test_unexpected_final_readback_fails_without_retry(self):
        def ambiguous_copy(source, target):
            self.copy(source, target)
            if target == VAULT:
                self.state[target] = OTHER
        self.registry.copy.side_effect = ambiguous_copy
        with self.assertRaisesRegex(Refused, 'reconcile'):
            promote(self.api, self.registry, self.receipt)
        self.assertEqual(self.track.count(('copy', VAULT)), 1)


class AdmissionTest(unittest.TestCase):
    def test_fail_closed_dispatch_and_receipt(self):
        env = {'GITHUB_REPOSITORY': REPO, 'GITHUB_REF': MAIN, 'GITHUB_SHA': RECEIPT.commit,
               'GITHUB_EVENT_NAME': 'workflow_dispatch', 'VAULT_MIGRATION': MIGRATION,
               'VAULT_RECEIPT': json.dumps(asdict(RECEIPT)), 'GH_RELEASE_TOKEN': 'test-release',
               'VAULT_STAGING_USER': 'fixture-reader', 'VAULT_STAGING_READ': 'test-read',
               'VAULT_PUBLISH_USER': 'fixture-publisher', 'VAULT_PUBLISH_TOKEN': 'test-write'}
        git = {'HEAD': RECEIPT.commit, 'HEAD^{tree}': RECEIPT.tree}.__getitem__
        self.assertEqual(admission(env, git, RECEIPT.version), RECEIPT)
        for key, value in [('GITHUB_REPOSITORY', 'example/fork'), ('GITHUB_REF', 'refs/heads/dev'),
                           ('GITHUB_EVENT_NAME', 'push'), ('VAULT_MIGRATION', ''), ('GITHUB_SHA', '0'*40),
                           ('VAULT_PUBLISH_TOKEN', ''), ('VAULT_PUBLISH_USER', 'fixture-reader')]:
            with self.subTest(key=key), self.assertRaises(Refused):
                admission({**env, key: value}, git, RECEIPT.version)
        for field, value in [('version', '$(id)'), ('digest', 'other:latest'), ('tree', '../conf'),
                             ('previous', 'vault'), ('commit', 'main')]:
            with self.subTest(field=field), self.assertRaises(Refused):
                altered = {**asdict(RECEIPT), field: value}
                admission({**env, 'VAULT_RECEIPT': json.dumps(altered)}, git, RECEIPT.version)
        with self.assertRaisesRegex(Refused, 'tree or package version'):
            admission(env, git, '3.1.0')

    @patch('promote_source.subprocess.run')
    def test_registry_transport_uses_separate_auth_and_preserves_digest(self, run):
        registry = Registry('staging-file', 'production-file')
        run.return_value = Mock(returncode=0, stdout=MANIFEST)
        digest = registry.digest(STAGING + '@' + GOOD)
        self.assertEqual(digest, 'sha256:bafebd36189ad3688b7b3915ea55d461e0bfcfbdde11e54b0a123999fb6be50f')
        registry.copy(STAGING + '@' + GOOD, RECEIPT.image_tag)
        self.assertEqual(run.call_args.args[0], ['skopeo', 'copy', '--all', '--preserve-digests',
                                                '--src-authfile', 'staging-file', '--dest-authfile', 'production-file',
                                                'docker://' + STAGING + '@' + GOOD, 'docker://' + RECEIPT.image_tag])
