from unittest.mock import Mock
from config_store import ConfigStore
from samsung_local import SamsungLocalService


def test_automatic_refresh_reuses_recent_snapshot_but_manual_refresh_bypasses(tmp_path,monkeypatch):
    now=[1000.0]
    monkeypatch.setattr('samsung_local.time.time',lambda:now[0])
    service=SamsungLocalService(ConfigStore(tmp_path),demo=True)
    service.connect=Mock(wraps=service.connect)
    service.refresh(automatic=True)
    assert service.connect.call_count==1
    now[0]+=59
    service.refresh(automatic=True)
    assert service.connect.call_count==1
    service.refresh()
    assert service.connect.call_count==2
    now[0]+=60
    service.refresh(automatic=True)
    assert service.connect.call_count==3
    service.disconnect()
    service.refresh(automatic=True)
    assert service.connect.call_count==4
