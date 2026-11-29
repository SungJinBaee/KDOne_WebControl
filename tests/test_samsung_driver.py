from contextlib import contextmanager
from types import SimpleNamespace
import json
import pytest

from config_store import ConfigStore
from errors import HubError
from samsung_local import KITCHEN, SamsungLocalClient, SamsungLocalService, normalize_states
from webapp import create_app
from samsung_options import OPTION_SPECS, PREFIX, ResourceNotFound, option_state, read_options
import copy


class ControlClient(SamsungLocalClient):
    def __init__(self, ident=KITCHEN):
        self.ident = ident
        self.power, self.mode, self.target = True, 'Cool', 27.0
        self.writes = []
        self.closed = False
        self.timeout_after_apply = False
        self.ignore = False
        self.fail_readback = False
    def get_resource(self, path, timeout=3):
        if path == '/device/0':
            return [{'href': '/subdevices/vs/0', 'rep': {'x.com.samsung.da.subdeviceIdList': [self.ident]}}]
        assert path.startswith('/' + self.ident + '/')
        resource = path[len(self.ident) + 1:]
        if resource == '/power/0': return {'value': self.power}
        if resource == '/mode/vs/0': return {'x.com.samsung.da.modes': [self.mode], 'x.com.samsung.da.supportedModes': ['Cool', 'Wind', 'Auto']}
        if resource == '/temperature/desired/0':
            if self.fail_readback and self.writes: raise TimeoutError()
            return {'temperature': self.target, 'units': 'C', 'if': ['oic.if.a'], 'range': [16, 30]}
        if resource == '/temperatures/indoor/vs/0':
            return {'x.com.samsung.da.current': 26.7, 'x.com.samsung.da.desired': self.target,
                    'x.com.samsung.da.minimum': 18, 'x.com.samsung.da.maximum': 30,
                    'x.com.samsung.da.increment': 1, 'x.com.samsung.da.unit': 'Celsius'}
        raise AssertionError('Unexpected read')
    def post(self, path, body, **kwargs):
        assert path[0] == self.ident
        assert kwargs['query'] == ('if=oic.if.a',)
        self.writes.append((path, body))
        if not self.ignore:
            if path[1:] == ['temperature', 'desired', '0']:
                assert type(body['temperature']) is float
                self.target = body['temperature']
            elif path[1:] == ['power', 'vs', '0']: self.power = body['x.com.samsung.da.power'] == 'On'
            elif path[1:] == ['mode', 'vs', '0']: self.mode = body['x.com.samsung.da.modes'][0]
            else: raise AssertionError('Unexpected write')
        if self.timeout_after_apply: raise TimeoutError('private-value')
        return 0x44, b''
    @contextmanager
    def connection(self, config):
        try:
            yield self, self.get_resource, SimpleNamespace(dumps=lambda data: data)
        finally: self.closed = True


def action(field='temperature', value=28):
    return {'device_id': KITCHEN, 'field': field, 'value': value}


class OptionClient(ControlClient):
    def __init__(self, ident=KITCHEN):
        super().__init__(ident)
        self.reads=[]
        self.resources = {}
        for key,spec in OPTION_SPECS.items():
            raw = self.resources.setdefault(spec['path'],{'if':['oic.if.a']})
            raw[PREFIX+spec['field']] = '0' if key=='fan_speed' else 'Fix' if key=='wind_direction' else 'Off'
            if spec.get('supported'):
                raw[PREFIX+spec['supported']] = list(spec['values'])
    def get_resource(self,path,timeout=3):
        self.reads.append(path)
        resource = path[len(self.ident)+1:]
        if resource in self.resources:
            assert path.startswith('/'+self.ident+'/')
            raw = self.resources[resource]
            if raw is None:
                raise ResourceNotFound()
            return copy.deepcopy(raw)
        return super().get_resource(path,timeout)
    def post(self,path,body,**kwargs):
        self.reads_at_write=len(self.reads)
        resource = '/'+ '/'.join(path[1:])
        if resource not in self.resources:
            return super().post(path,body,**kwargs)
        assert path[0]==self.ident and kwargs['query']==('if=oic.if.a',)
        assert len(body)==1
        self.writes.append((path,body))
        if not self.ignore:
            self.resources[resource].update(body)
        if self.timeout_after_apply:
            raise TimeoutError('private-secret')
        return 0x44,b''


@pytest.mark.parametrize('unit', range(5))
@pytest.mark.parametrize('field,value',[('fan_speed','2'),('wind_direction','Up_And_Low'),
                                       ('air_purify','On'),('wind_free','On'),
                                       ('long_wind','On'),('auto_dry','On')])
def test_all_room_options_single_field_targeted_writes_and_readback(unit,field,value):
    ident = KITCHEN[:-1]+str(unit)
    client = OptionClient(ident)
    spec = OPTION_SPECS[field]
    result = client.control({'names':{ident:'room'}},{'device_id':ident,'field':field,'value':value})
    assert result['confirmed'] and not result['warning']
    assert client.writes == [([ident]+spec['path'].strip('/').split('/'),{PREFIX+spec['field']:value})]
    assert result['device']['options'][field]['value']==value
    assert result['device']['power'] is True and result['device']['mode']=='Cool'
    assert client.closed


def test_unsupported_and_failed_option_reads_distinguished_without_base_failure():
    def absent(path,**kwargs):
        raise ResourceNotFound()
    options,errors=read_options(absent,KITCHEN,True)
    assert all(o['supported'] is False for o in options.values()) and not errors
    def failed(path,**kwargs):
        raise TimeoutError('private-secret')
    options,errors=read_options(failed,KITCHEN,True)
    assert all(o['supported'] is None and not o['writable'] for o in options.values())
    assert len(errors)==5 and 'private-secret' not in str(options)+str(errors)


def test_airflow_shared_read_once_and_independent_disable_flags():
    client=OptionClient()
    raw=client.resources['/airflow/vs/0']
    raw[PREFIX+'displaycondition.speedLevel']='Disable'
    calls=[]
    def read(path,**kwargs):
        calls.append(path)
        return client.get_resource(path)
    options,_=read_options(read,KITCHEN,True)
    assert len(calls)==5
    assert options['fan_speed']['value']=='0' and not options['fan_speed']['writable']
    assert options['wind_direction']['writable']
    with pytest.raises(HubError):
        client.control({'names':{KITCHEN:'room'}},action('fan_speed','2'))
    assert not client.writes


@pytest.mark.parametrize('failure',['disabled','readonly','unknown-condition','unsupported-choice','bad-current'])
def test_fresh_capability_validation_rejects_unsafe_write(failure):
    client=OptionClient()
    raw=client.resources['/airflow/vs/0']
    if failure=='disabled':raw[PREFIX+'displaycondition']='Disable'
    if failure=='unknown-condition':raw[PREFIX+'displaycondition']='Unknown'
    if failure=='readonly':raw['if']=['oic.if.s']
    if failure=='unsupported-choice':raw[PREFIX+'supportedSpeedLevels']=['0']
    if failure=='bad-current':raw[PREFIX+'speedLevel']=True
    with pytest.raises(HubError):client.control({'names':{KITCHEN:'room'}},action('fan_speed','2'))
    assert not client.writes and client.closed


def test_dry_setting_can_change_while_off_when_actuator_enabled_without_start_command():
    client=OptionClient();client.power=False
    result=client.control({'names':{KITCHEN:'room'}},action('auto_dry','On'))
    assert result['confirmed'] and result['device']['power'] is False
    assert client.writes==[([KITCHEN,'option','autoclean','vs','0'],{PREFIX+'settingStatus':'On'})]
    client.writes.clear()
    with pytest.raises(HubError):client.control({'names':{KITCHEN:'room'}},action('long_wind','On'))
    assert not client.writes


def test_option_ack_without_apply_and_timeout_never_retries_post(monkeypatch):
    monkeypatch.setattr('samsung_local.time.sleep',lambda _:None)
    client=OptionClient();client.ignore=True
    result=client.control({'names':{KITCHEN:'room'}},action('wind_free','On'))
    assert not result['confirmed'] and result['warning'] and len(client.writes)==1
    client=OptionClient();client.timeout_after_apply=True
    result=client.control({'names':{KITCHEN:'room'}},action('wind_free','On'))
    assert result['confirmed'] and len(client.writes)==1 and 'private-secret' not in str(result)


@pytest.mark.parametrize('field,value',[('fan_speed','2'),('wind_direction','All'),('air_purify','On'),
                                      ('wind_free','On'),('long_wind','On'),('auto_dry','On'),
                                      ('temperature',28),('mode','Wind')])
def test_cached_control_reads_back_only_changed_resource(field,value):
    client=OptionClient()
    previous=client.read_device(client.get_resource,KITCHEN,include_options=True)
    before=copy.deepcopy(previous)
    client.reads.clear()
    result=client.control({'names':{KITCHEN:'room'}},action(field,value),previous=previous)
    assert result['confirmed'] and previous==before
    path=OPTION_SPECS[field]['path'] if field in OPTION_SPECS else '/temperature/desired/0' if field=='temperature' else '/mode/vs/0'
    expected=['/'+KITCHEN+path]
    if field=='mode':expected.append('/'+KITCHEN+'/temperature/desired/0')
    assert client.reads[client.reads_at_write:]==expected
    assert result['device']['current_temperature']==before['current_temperature']
    assert result['device']['updated']==before['updated']
    if field in OPTION_SPECS:
        assert all(result['device']['options'][key]==before['options'][key] for key in OPTION_SPECS if key!=field)


def test_turning_on_reads_only_basic_state_and_turning_off_only_reads_power():
    client=OptionClient();client.power=False
    previous=client.read_device(client.get_resource,KITCHEN)
    result=client.control({'names':{KITCHEN:'room'}},action('power',True),previous=previous)
    assert result['confirmed'] and not result['device']['options_loaded']
    after=client.reads[client.reads_at_write:]
    assert all('/'+KITCHEN+spec['path'] not in after for spec in OPTION_SPECS.values())
    client.writes.clear();client.reads.clear()
    result=client.control({'names':{KITCHEN:'room'}},action('power',False),previous=result['device'])
    assert result['confirmed']
    assert client.reads[client.reads_at_write:]==['/'+KITCHEN+'/power/0']
    assert all(o['value'] is None for o in result['device']['options'].values())


@pytest.mark.parametrize('mode',['Auto','Dry'])
def test_auto_and_dry_mode_writes_require_device_support(mode):
    class FourModes(OptionClient):
        def get_resource(self,path,timeout=3):
            result=super().get_resource(path,timeout)
            if path.endswith('/mode/vs/0'):
                result['x.com.samsung.da.supportedModes']=['Auto','Cool','Dry','Wind']
            return result
    client=FourModes()
    previous=client.read_device(client.get_resource,KITCHEN)
    result=client.control({'names':{KITCHEN:'room'}},action('mode',mode),previous=previous)
    assert result['confirmed'] and result['device']['mode']==mode
    assert client.writes[0][1]=={'x.com.samsung.da.modes':[mode]}
    unsupported=OptionClient()
    if mode=='Dry':
        with pytest.raises(HubError):
            unsupported.control({'names':{KITCHEN:'room'}},action('mode',mode))
        assert not unsupported.writes


def test_mode_change_refreshes_its_separate_saved_temperature():
    class ModeTemperatureClient(OptionClient):
        def post(self,path,body,**kwargs):
            result=super().post(path,body,**kwargs)
            if path[1:]==['mode','vs','0']:
                self.target=24.0
            return result
    client=ModeTemperatureClient()
    previous=client.read_device(client.get_resource,KITCHEN,include_options=True)
    assert previous['target_temperature']==27.0
    result=client.control({'names':{KITCHEN:'room'}},action('mode','Wind'),previous=previous)
    assert result['device']['target_temperature']==24.0
    assert client.reads[client.reads_at_write:]==['/'+KITCHEN+'/mode/vs/0','/'+KITCHEN+'/temperature/desired/0']


def test_expanded_unit_reads_its_options_only():
    client=OptionClient()
    result=client.read_unit_options({'names':{KITCHEN:'room'}},KITCHEN)
    assert len(result['options'])==6 and not result['errors']
    assert len(client.reads)==10 # List validation, four basic resources and five option resources.
    assert client.reads[0]=='/device/0'
    assert all(path.startswith('/'+KITCHEN+'/') for path in client.reads[1:])
    assert result['device']['current_temperature']==26.7
    assert not client.writes


def test_popup_reuses_verified_list_but_reads_all_selected_settings():
    client=OptionClient()
    result=client.read_unit_options({},KITCHEN,verified_ids=(KITCHEN,))
    assert len(client.reads)==9
    assert all(path.startswith('/'+KITCHEN+'/') for path in client.reads)
    assert result['device']['target_temperature']==27.0
    assert len(result['options'])==6 and not result['errors']
    with pytest.raises(HubError):
        client.read_unit_options({},KITCHEN,verified_ids=())
    assert len(client.reads)==9 and not client.writes


def test_display_order_applies_without_changing_device_ids(tmp_path):
    service=SamsungLocalService(ConfigStore(tmp_path),demo=True)
    state=service.connect()
    assert [device['name'] for device in state['devices']]==['거실에어컨','주방에어컨','안방에어컨','침실2에어컨','침실3에어컨']
    assert [device['id'] for device in state['devices']]==['demo-3','demo-4','demo-2','demo-0','demo-1']


