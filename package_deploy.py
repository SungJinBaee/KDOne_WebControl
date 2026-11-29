"""Build matched KDOne Docker/Web Station bundles without private config or DBs."""
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

import package_nas
import package_webstation


def package(target_name='kdone-cooling-deploy.zip'):
    package_nas.package()
    package_webstation.package()
    root=Path(__file__).resolve().parent
    artifacts=root/'artifacts'
    files={}
    for prefix,name in (('docker','kdone-home-nas.zip'),('web','kdone-webstation.zip')):
        with ZipFile(artifacts/name) as archive:
            for member in archive.namelist():
                files[prefix+'/'+member]=archive.read(member)
    for asset in ('static/app.js','static/app.css','static/cooling.js','static/cooling.css'):
        assert files['docker/'+asset]==files['web/'+asset]
    assert files['docker/templates/index.html']!=(files['web/index.html'])
    for name,blob in files.items():
        destination=artifacts/name
        destination.parent.mkdir(parents=True,exist_ok=True)
        destination.write_bytes(blob)
    files['DEPLOY.txt']='''KDOne Home Control + Samsung local cooling

Read docker/COOLING_INTEGRATION.md before applying.

Copy docker/ contents to the EXISTING NAS KDOne Docker project folder.
Keep its Compose project name and kdone-data volume to preserve usage and schedules.
Preserve config/settings.json, config/secrets.json and KDOne authentication files.
Copy the existing Home Control Hub config/samsung_local.json into KDOne config/.
No private configuration, credentials or databases are included in this archive.

From the existing KDOne project folder:
sudo docker compose up -d --build --force-recreate kdone
curl -i --max-time 5 http://127.0.0.1:8088/api/session

Host networking is enabled for Samsung CoAP. Empty PORTS in compose ps is normal.
The API binds only to 127.0.0.1:8088. The existing PHP target and site ports remain.

Copy web/ contents to the EXISTING KDOne Web Station document root.
Replace index.html, api.php and all four static assets together. Press Ctrl+F5.
Do not place config/ in a public web folder. Do not run docker compose down -v.

Login with the existing PIN. Opening the cooling menu automatically reads power states.
Cooling power is also preloaded immediately after login on the initial dashboard.
Use the shared page refresh button to read cooling power states again.
Cooling shortcut buttons support ordered device actions, waits, editing and deletion.
Shortcut definitions and progress are stored in cooling.sqlite3 on the existing data volume.
KDOne automations refresh saved authentication before the first device command of each run.
Validate one appliance at a time. The standalone Hub can be stopped after validation.
'''.encode('utf-8')
    manifest={name:hashlib.sha256(blob).hexdigest() for name,blob in files.items()}
    files['manifest.json']=json.dumps(manifest,indent=2).encode('utf-8')
    target=artifacts/target_name
    with ZipFile(target,'w',ZIP_DEFLATED) as archive:
        for name,blob in sorted(files.items()):
            archive.writestr(name,blob)
    with ZipFile(target) as archive:
        assert archive.testzip() is None
        for name,digest in manifest.items():
            assert hashlib.sha256(archive.read(name)).hexdigest()==digest
    print(f'{target}\nMatched docker/ and web/ bundles; SHA-256 manifest verified')


if __name__=='__main__':
    package()
