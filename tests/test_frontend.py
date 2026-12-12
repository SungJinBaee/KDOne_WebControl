import hashlib
import json
import struct
import re
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin
from zipfile import ZipFile

import package_webstation


class IDs(HTMLParser):
    def __init__(self):
        super().__init__()
        self.values = set()

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key == "id":
                self.values.add(value)


def test_javascript_literal_dom_references_exist():
    root = Path(__file__).resolve().parents[1]
    parser = IDs()
    parser.feed((root / "templates/index.html").read_text(encoding="utf-8"))
    references = set(re.findall(r'\$\("([a-z][a-z0-9-]+)"\)', (root / "static/app.js").read_text(encoding="utf-8")))
    assert references <= parser.values, references - parser.values


def test_webstation_bundle_has_matched_assets_and_no_secrets():
    package_webstation.package()
    root = Path(__file__).resolve().parents[1]
    with ZipFile(root / "artifacts/kdone-webstation.zip") as archive:
        assert set(archive.namelist()) == {
            "index.html", "api.php", "static/app.js", "static/app.css",
            "static/cooling.js", "static/cooling.css", "static/manifest.json",
            "static/icons/kdone-192.png", "static/icons/kdone-512.png",
        }
        html = archive.read("index.html").decode("utf-8")
        assert 'content="api.php?path="' in html
        for name in ("static/app.js", "static/app.css", "static/cooling.js", "static/cooling.css"):
            version = hashlib.sha256(archive.read(name)).hexdigest()[:12]
            assert f'{name}?v={version}' in html
        assert 'id="settings-auth-updated"' in html

        manifest_path = "static/manifest.json"
        manifest = json.loads(archive.read(manifest_path))
        assert re.search(r'rel="manifest" href="static/manifest\.json\?v=[a-f0-9]+"', html)
        assert re.search(r'rel="apple-touch-icon" href="static/icons/kdone-192\.png\?v=[a-f0-9]+"', html)
        assert manifest["display"] == "standalone"
        for base in ("https://nas.example/", "https://nas.example/kdone/"):
            manifest_url = urljoin(base, manifest_path)
            for field in ("scope", "start_url"):
                assert urljoin(manifest_url, manifest[field]) == base
        for icon in manifest["icons"]:
            path = urljoin(manifest_path, icon["src"])
            png = archive.read(path)
            assert png.startswith(b"\x89PNG\r\n\x1a\n")
            width, height = struct.unpack_from(">II", png, 16)
            assert icon["sizes"] == f"{width}x{height}"
        assert {icon["sizes"] for icon in manifest["icons"]} == {"192x192", "512x512"}
