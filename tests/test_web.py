"""Local studio: nothing on the internet can talk to it, and the website no longer pairs with it.

The website (rhenium.accurova.com) runs in the browser on its own (web/build.py). studio.py serves only its own page
on 127.0.0.1, sends no CORS headers, and hands its token to nobody but that page."""
import http.client, os, sys, threading
import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import studio  # noqa: E402
sys.path.insert(0, os.path.join(ROOT, 'web'))
import build  # noqa: E402

WEB = 'https://rhenium.accurova.com'


@pytest.fixture(scope='module')
def port():
    srv = studio.Server(('127.0.0.1', 0), studio.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv.server_address[1]
    srv.shutdown()


def call(port, path, method='GET', headers=None, body=None):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
    c.request(method, path, body=body, headers={'Host': f'127.0.0.1:{port}', **(headers or {})})
    r = c.getresponse(); data = r.read(); c.close()
    return r.status, dict(r.getheaders()), data


@pytest.mark.parametrize('origin', [None, WEB, 'https://evil.example'])
def test_pairing_endpoint_is_gone_and_leaks_no_token(port, origin):
    code, hd, data = call(port, '/api/pair', headers={'Origin': origin} if origin else {})
    assert code != 200 and studio.TOKEN.encode() not in data
    assert 'Access-Control-Allow-Origin' not in hd


@pytest.mark.parametrize('origin', [WEB, 'https://evil.example'])
def test_no_site_gets_cors_headers_even_with_the_token(port, origin):
    code, hd, _ = call(port, '/api/env', headers={'Origin': origin, 'X-Token': studio.TOKEN})
    assert code == 200
    assert 'Access-Control-Allow-Origin' not in hd


@pytest.mark.parametrize('origin', [WEB, 'https://evil.example'])
def test_no_preflight_answered(port, origin):
    code, hd, _ = call(port, '/api/save', 'OPTIONS', {'Origin': origin, 'Access-Control-Request-Method': 'POST',
                                                      'Access-Control-Request-Private-Network': 'true'})
    assert code != 204 and 'Access-Control-Allow-Origin' not in hd
    assert 'Access-Control-Allow-Private-Network' not in hd


def test_api_needs_the_token(port):
    assert call(port, '/api/env', headers={'Origin': WEB})[0] == 403
    assert call(port, '/api/env')[0] == 403
    assert call(port, '/api/env', headers={'X-Token': studio.TOKEN})[0] == 200


def test_host_check_still_blocks_rebinding(port):
    assert call(port, '/', headers={'Host': 'rhenium.accurova.com'})[0] == 403
    assert call(port, '/api/env', headers={'Host': 'rhenium.accurova.com', 'X-Token': studio.TOKEN})[0] == 403


def test_build_publishes_browser_app_assets(tmp_path, monkeypatch):
    monkeypatch.setattr(build, 'DIST', str(tmp_path / 'dist'))
    fonts = build.build()
    files = sorted(os.path.relpath(os.path.join(d, f), build.DIST).replace(os.sep, '/')
                   for d, _, fs in os.walk(build.DIST) for f in fs)
    required = {'index.html', '_headers', 'app.js', 'app.css', 'theme-init.js',
                'js/core/edl.js', 'js/core/grade.js', 'js/core/subs.js',
                'js/store/capability.js', 'js/store/vfs.js', 'js/store/handles.js',
                'js/store/projects.js', 'js/store/files.js',
                'vendor/mediabunny.min.mjs', 'vendor/mediabunny.LICENSE', 'vendor/README.md',
                'sample/sample.mp4', 'sample/sample.jpg'}
    assert required <= set(files)
    root_files = {'index.html', '_headers', 'app.js', 'app.css', 'theme-init.js'}
    prefixes = ('js/', 'fonts/', 'vendor/', 'sample/')
    assert all(f in root_files or f.startswith(prefixes) for f in files), [f for f in files if not (f in root_files or f.startswith(prefixes))]
    assert 'js/package.json' not in files and not any(f.startswith('js/tests/') for f in files)
    assert {f'fonts/{n}' for n in fonts} <= set(files) and len(fonts) >= 7
    hdr = (tmp_path / 'dist' / '_headers').read_text()
    assert "connect-src 'self'" in hdr and '127.0.0.1' not in hdr and "frame-ancestors 'none'" in hdr
    assert "script-src 'self' 'wasm-unsafe-eval'" in hdr and "worker-src 'self' blob:" in hdr
    assert 'Cross-Origin-Opener-Policy: same-origin' in hdr and 'Cross-Origin-Embedder-Policy: credentialless' in hdr
    # The website runs itself: no local studio pairing, no token substitution.
    for rel in ('index.html', 'app.js', 'theme-init.js'):
        text = (tmp_path / 'dist' / rel).read_text(encoding='utf-8')
        assert '127.0.0.1' not in text and '__TOKEN__' not in text and '/api/pair' not in text
    for d, _, fs in os.walk(tmp_path / 'dist' / 'js'):
        for f in fs:
            text = open(os.path.join(d, f), encoding='utf-8').read()
            assert '127.0.0.1' not in text and '__TOKEN__' not in text and '/api/pair' not in text, f


def test_dropped_connections_print_nothing(capsys):
    srv = studio.Server(('127.0.0.1', 0), studio.Handler)
    try:
        try: raise ConnectionResetError(10054, 'closed by the remote host')
        except ConnectionResetError: srv.handle_error(None, ('127.0.0.1', 1))
        assert capsys.readouterr().err == ''
    finally:
        srv.server_close()


def test_local_page_has_no_website_pairing():
    # studio.py serves this page itself; it must not look for a studio or talk to the website.
    page = open(build.OLD_PAGE, encoding='utf-8').read()
    assert f'const API_VERSION = {studio.API_VERSION};' in page
    assert page.count('__TOKEN__') == 1       # studio.py replaces every occurrence
    for gone in ('/api/pair', 'HOSTED', 'rhenium.accurova.com', '/auth/', '/cloud/'):
        assert gone not in page, gone
