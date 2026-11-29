import time
from unittest.mock import Mock

import pytest

from config_store import ConfigStore
from cooling_shortcuts import CoolingShortcuts
from errors import HubError
from samsung_local import SamsungLocalService
from home_service import HomeService,HomeError
from schedules import Schedules


def step(field='power',value=True):
    return {'type':'action','action':{'device_id':'demo-4','field':field,'value':value}}


@pytest.fixture
def shortcuts(tmp_path):
    local=SamsungLocalService(ConfigStore(tmp_path/'config'),demo=True)
    manager=CoolingShortcuts(tmp_path/'cooling.sqlite3',local)
    yield manager
    manager.close()


def test_sequence_wait_edit_delete_and_persistence(shortcuts,tmp_path):
    manager=shortcuts
    identity=manager.save('Kitchen',[step(),step('mode','Cool'),step('temperature',26),{'type':'wait','minutes':1},step('power',False)])
    manager.run(identity)
    with pytest.raises(HubError):manager.run(identity)
    with pytest.raises(HubError):manager.delete(identity)
    now=time.time()+1
    for index in range(4):manager.tick(now+index)
    assert manager.list()['active']
    kitchen=next(d for d in manager.service.state()['devices'] if d['id']=='demo-4')
    assert kitchen['power'] and kitchen['target_temperature']==26
    manager.tick(now+30)
    assert manager.list()['active']
    # Waiting rows resume after a process restart, with no repeated prior commands.
    other=CoolingShortcuts(tmp_path/'cooling.sqlite3',manager.service)
    try:
        other.tick(now+65)
        assert not other.list()['active']
        assert other.list()['items'][0]['last_run']['status']=='done'
        assert not next(d for d in manager.service.state()['devices'] if d['id']=='demo-4')['power']
        other.save('Renamed',[step('power',False)],identity)
        assert other.list()['items'][0]['name']=='Renamed'
        other.delete(identity)
        assert other.list()['items']==[]
    finally:other.close()


@pytest.mark.parametrize('steps',[[None],[{}],[{'type':'wait','minutes':1}],[step('temperature',99)],[step('power','true')]])
def test_invalid_shortcut_is_not_saved(shortcuts,steps):
    with pytest.raises(HubError):shortcuts.save('bad',steps)
    assert shortcuts.list()['items']==[]


def test_uncertain_write_stops_without_replay(shortcuts):
    identity=shortcuts.save('One',[step(),step('power',False)])
    shortcuts.service.control=Mock(return_value={'confirmed':False,'warning':'not confirmed'})
    shortcuts.run(identity)
    shortcuts.tick(time.time()+1)
    shortcuts.tick(time.time()+10)
    assert shortcuts.service.control.call_count==1
    assert shortcuts.list()['items'][0]['last_run']['status']=='failed'


def test_interrupted_running_row_is_failed_on_restart(shortcuts,tmp_path):
    identity=shortcuts.save('One',[step()]);shortcuts.run(identity)
    with shortcuts.db:shortcuts.db.execute("UPDATE runs SET status='running'")
    other=CoolingShortcuts(tmp_path/'cooling.sqlite3',shortcuts.service)
    try:
        other.tick(time.time()+1)
        assert other.list()['items'][0]['last_run']['status']=='failed'
        assert not other.service.connected
    finally:other.close()


def test_automation_refreshes_before_first_command_once(tmp_path):
    home=HomeService(demo=True);events=[]
    home.prepare_automation=Mock(side_effect=lambda:events.append('refresh'))
    original=home.control
    home.control=Mock(side_effect=lambda action:(events.append('control'),original(action))[1])
    jobs=Schedules(tmp_path/'jobs.sqlite3',home)
    action={'family':'lights','group':'1','sub':'1','field':'OnOffStatus','value':'Off'}
    try:
        now=time.time()
        identity=jobs.add_sequence([{'type':'action','action':action},{'type':'action','action':{**action,'value':'On'}}],{'kind':'interval','minutes':10,'anchor':now+2},'test')
        jobs.tick(now+3);jobs.tick(now+4)
        assert events==['refresh','control','control']
        assert jobs.automation_list()[0]['last_status']=='done'
        home.prepare_automation.side_effect=HomeError('Refresh failed')
        home.control.reset_mock()
        jobs.run_automation(identity);jobs.tick(time.time()+1)
        assert not home.control.called
        assert jobs.automation_list()[0]['last_status']=='failed'
        assert 'Refresh failed' in jobs.automation_list()[0]['last_error']
    finally:jobs.close()


def test_home_automation_preparation_requires_successful_token_refresh():
    home=HomeService();home.restore_connection=Mock(return_value=False)
    with pytest.raises(HomeError):home.prepare_automation()
    home.restore_connection.assert_called_once_with(force=True)
