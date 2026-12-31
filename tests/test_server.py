import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from scripts.serve_gasreport import GasReportServer

FIXTURE = Path(__file__).parent / 'fixtures' / 'snapshot.json'


class ServerSecurityTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        (self.root / 'src').mkdir()
        (self.root / '.git').mkdir()
        (self.root / 'downloads').mkdir()
        (self.root / 'index.html').write_text('<!doctype html><title>Synthetic app</title>')
        (self.root / '.git' / 'config').write_text('private synthetic configuration')
        (self.root / 'src' / 'data.js').write_text('window.GAS_REPORT_DATA = null;\n')
        (self.root / 'secret.xlsx').write_bytes(b'not a real workbook')
        self.server = GasReportServer(('127.0.0.1', 0), root=self.root, store_path=self.root / 'private' / 'state.json')
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f'http://127.0.0.1:{self.server.server_port}'
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.directory.cleanup()

    def request(self, path, data=None, headers=None, method=None):
        default = {'X-GasReport-Request': '1'}
        if data is not None:
            default.update({'Content-Type': 'application/json', 'X-GasReport-CSRF': self.server.csrf_token})
        default.update(headers or {})
        body = None if data is None else json.dumps(data).encode()
        request = urllib.request.Request(self.base + path, data=body, headers=default, method=method)
        try:
            response = self.opener.open(request, timeout=3)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read()

    def test_public_assets_but_not_workspace_files(self):
        self.assertEqual(self.request('/')[0], 200)
        for name in ['dashboard.js', 'workbook-import.js', 'year-ledger.js']:
            (self.root / 'src' / name).write_text('/* synthetic module */')
            self.assertEqual(self.request('/src/' + name)[0], 200)
        for path in ['/src/data.js', '/.git/config', '/secret.xlsx', '/private/state.json', '/%2e%2e/secret.xlsx', '/src/']:
            with self.subTest(path=path):
                self.assertEqual(self.request(path)[0], 404)

    def test_external_script_cannot_load_data(self):
        for path in ['/api/data', '/api/status', '/api/latest-workbook']:
            self.assertEqual(self.request(path, headers={'X-GasReport-Request': ''})[0], 403)
            self.assertEqual(self.request(path, headers={'Sec-Fetch-Site': 'cross-site'})[0], 403)
        self.assertEqual(self.request('/src/data.js', headers={'Sec-Fetch-Site': 'cross-site'})[0], 404)

    def test_plaintext_csrf_and_untrusted_host_are_rejected(self):
        payload = {'path': str(self.root / 'downloads')}
        for headers in [
            {'Origin': 'https://example.invalid', 'Content-Type': 'text/plain'},
            {'Origin': 'null'}, {'Origin': f'http://localhost:{self.server.server_port}'},
            {'Host': f'example.invalid:{self.server.server_port}'},
            {'Content-Type': 'text/plain'}, {'X-GasReport-CSRF': ''}, {'X-GasReport-Request': ''},
        ]:
            with self.subTest(headers=headers):
                self.assertEqual(self.request('/api/source-directory', payload, headers)[0], 403)
                self.assertIsNone(self.server.source_directory())

    def test_source_selection_is_private_and_persistent(self):
        directory = self.root / 'downloads'
        name = '特气每日用量记录表2026年最新版 (2).xlsx'
        (directory / name).write_bytes(b'synthetic workbook bytes')
        (directory / '~$特气每日用量记录表2026年最新版.xlsx').write_bytes(b'lock file')
        self.assertEqual(self.request('/api/source-directory', {'path': str(directory)}, {'Origin': self.base})[0], 200)
        status, headers, body = self.request('/api/status')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)['latestWorkbook']['name'], name)
        self.assertEqual(self.server.source_directory(), directory.resolve())
        self.assertEqual(headers['Cross-Origin-Resource-Policy'], 'same-origin')
        status, headers, body = self.request('/api/latest-workbook')
        self.assertEqual(status, 200)
        self.assertEqual(body, b'synthetic workbook bytes')

    def test_directory_prefers_business_year_before_modification_time(self):
        directory = self.root / 'downloads'
        for timestamp, name in enumerate([
            '特气每日用量记录表2027年最新版.xlsx', '特气每日用量记录表2027年最新版 (2).XLSM',
            '特气每日用量记录表2026年最新版.xlsx', '特气每日用量记录表2100年最新版.xls',
            '~$特气每日用量记录表2028年最新版.xlsx', '特气每日用量记录表2028年最新版 (draft).xlsx',
        ]):
            path = directory / name
            path.write_bytes(str(timestamp).encode())
            os.utime(path, (1700000000 + timestamp, 1700000000 + timestamp))
        self.assertEqual(self.request('/api/source-directory', {'path': str(directory)})[0], 200)
        self.assertEqual(self.request('/api/latest-workbook')[2], b'1')

    def test_save_requires_revision_and_complete_schema(self):
        data = json.loads(FIXTURE.read_text())
        self.assertEqual(self.request('/api/save-data', {'data': data})[0], 409)
        self.assertEqual(self.request('/api/save-data', {'data': data, 'expectedRevision': 0})[0], 200)
        self.assertEqual(self.request('/api/save-data', {'data': data, 'expectedRevision': 0})[0], 409)
        data['units'] = None
        self.assertEqual(self.request('/api/save-data', {'data': data, 'expectedRevision': 1})[0], 400)
        status, _, body = self.request('/api/data')
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)['data']['units'], ['kg'])

    def test_cross_origin_save_cannot_modify_revision(self):
        data = json.loads(FIXTURE.read_text())
        self.assertEqual(self.request('/api/save-data', {'data': data, 'expectedRevision': 0}, {'Origin': 'https://example.invalid'})[0], 403)
        self.assertEqual(self.server.store.load()['revision'], 0)
