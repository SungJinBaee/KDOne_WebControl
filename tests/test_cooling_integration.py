"""Shared PIN authentication and isolated KDOne/Samsung state. No appliances."""
import copy
from pathlib import Path
from unittest.mock import Mock

import pytest

from errors import HubError
from webapp import create_app
from home_service import HomeService


@pytest.fixture
def integrated(tmp_path):
    home=HomeService(demo=True)
    app=create_app({'TESTING':True,'DEMO':False,'ADMIN_PIN':'012345',
                    'SECRET_KEY':'test','CONFIG_DIR':str(tmp_path/'config'),
                    'DATA_DIR':str(tmp_path),'START_SCHEDULER':False},service=home)
    # Exercise real PIN authentication while using only simulated appliances.
    app.extensions['samsung_local'].demo=True
    yield app,app.test_client(),home
    app.extensions['jobs'].close()
    app.extensions['usage_archive'].close()
    app.extensions['cooling_shortcuts'].close()


def post(client,path,data):
    csrf=client.get('/api/session').json['csrf']
    return client.post(path,json=data,headers={'X-CSRF-Token':csrf})


def test_cooling_shares_pin_csrf_and_preserves_kdone_state(integrated):
    app,client,home=integrated
    assert client.get('/api/cooling/state').status_code==401
    assert client.get('/api/cooling/shortcuts').status_code==401
    assert post(client,'/api/cooling/shortcuts',{}).status_code==401
    for route in ('connect','refresh','disconnect','options','control'):
        assert post(client,'/api/local/'+route,{}).status_code==401
    assert post(client,'/api/login',{'pin':'012345'}).status_code==200
    before=client.get('/api/state').json
    assert client.post('/api/local/connect',json={}).status_code==403
    assert client.post('/api/cooling/shortcuts',json={}).status_code==403
    assert post(client,'/api/local/connect',{}).status_code==200
    cooling=client.get('/api/cooling/state').json
    assert [d['name'] for d in cooling['devices']]==['거실에어컨','주방에어컨','안방에어컨','침실2에어컨','침실3에어컨']
    kitchen=next(d for d in cooling['devices'] if d['name']=='주방에어컨')
    def control(field,value,confirm=True):
        return post(client,'/api/local/control',{'confirm':confirm,'action':{'device_id':kitchen['id'],'field':field,'value':value}})
    assert control('power',True,False).status_code==400
    assert control('power',True).json['confirmed']
    assert post(client,'/api/local/options',{'device_id':kitchen['id']}).status_code==200
    assert control('mode','Cool').json['confirmed']
    assert post(client,'/api/local/options',{'device_id':kitchen['id']}).status_code==200
    assert control('temperature',26).json['confirmed']
    for field,value in (('fan_speed','2'),('wind_direction','All'),('air_purify','On'),('wind_free','On'),('long_wind','On'),('auto_dry','Off')):
        assert control(field,value).json['confirmed']
    assert control('power',False).json['confirmed']
    after=client.get('/api/state').json
    assert after['devices']==before['devices']
    assert post(client,'/api/local/disconnect',{}).status_code==200
    assert client.get('/api/cooling/state').json['devices']==[]
    shortcut=post(client,'/api/cooling/shortcuts',{'name':'Kitchen','steps':[{'type':'action','action':{'device_id':'demo-4','field':'power','value':False}}]})
    assert shortcut.status_code==200
    identity=shortcut.json['id']
    assert post(client,f'/api/cooling/shortcuts/{identity}/run',{}).status_code==200
    app.extensions['cooling_shortcuts'].tick(__import__('time').time()+1)
    assert client.get('/api/cooling/shortcuts').json['items'][0]['last_run']['status']=='done'
    assert post(client,f'/api/cooling/shortcuts/{identity}/delete',{}).status_code==200
    assert post(client,'/api/logout',{}).status_code==200
    assert client.get('/api/cooling/state').status_code==401


def test_cooling_failure_is_json_and_does_not_disconnect_kdone(integrated):
    app,client,home=integrated
    post(client,'/api/login',{'pin':'012345'})
    before=copy.deepcopy(home.state())
    app.extensions['samsung_local'].client=Mock()
    app.extensions['samsung_local'].demo=False
    # Missing local PSK config has an actionable error; KDOne stays independent.
    response=post(client,'/api/local/connect',{})
    assert response.status_code==409 and 'samsung_local.json' in response.json['error']
    assert home.state()['devices']==before['devices']


def test_deploy_contains_cooling_and_preserves_existing_data_volume():
    root=Path(__file__).resolve().parents[1]
    compose=(root/'compose.yaml').read_text(encoding='utf-8')
    assert 'network_mode: host' in compose and 'kdone-data:/app/data' in compose
    docker=(root/'Dockerfile').read_text(encoding='utf-8')
    assert all(name in docker for name in ('samsung_local.py','samsung_options.py','cooling_shortcuts.py','errors.py'))
    assert '"--host", "127.0.0.1"' in docker
    php=(root/'webstation/api.php').read_text(encoding='utf-8')
    for route in ('cooling/state','local/connect','local/refresh','local/disconnect','local/options','local/control'):
        assert "'"+route+"'" in php
