"""AIM-H04N per-indoor option resources, validated from live GET metadata.

Only scalar fields on the observed actuator resources are written. No mode
options arrays, pairing, reset or automatic power/mode changes are used.
"""
from errors import HubError

PREFIX = 'x.com.samsung.da.'
OPTION_SPECS = {
    'fan_speed': {'label':'바람세기','path':'/airflow/vs/0','field':'speedLevel',
                  'supported':'supportedSpeedLevels','condition':'displaycondition.speedLevel',
                  'values':('0','1','2','3'),'needs_power':True},
    'wind_direction': {'label':'바람방향','path':'/airflow/vs/0','field':'direction',
                  'supported':'supportedDirections','condition':'displaycondition.direction',
                  'values':('Left_And_Right','Up_And_Low','All','Fix'),'needs_power':True},
    'air_purify': {'label':'청정','path':'/option/airpurify/vs/0','field':'modes',
                  'supported':'supportedModes','values':('On','Off'),'needs_power':False},
    'wind_free': {'label':'무풍','path':'/modeoption/windfree/vs/0','field':'windfree',
                  'values':('On','Off'),'needs_power':True},
    'long_wind': {'label':'롱바람','path':'/modeoption/windlong/vs/0','field':'windlong',
                  'values':('On','Off'),'needs_power':True},
    'auto_dry': {'label':'자동 건조','path':'/option/autoclean/vs/0','field':'settingStatus',
                  'supported':'supportedSettingStatus','values':('On','Off'),'needs_power':False},
}
OPTION_PATHS = tuple(dict.fromkeys(spec['path'] for spec in OPTION_SPECS.values()))


class ResourceNotFound(HubError):
    def __init__(self):
        super().__init__('기기가 이 리소스를 제공하지 않습니다.',404)


def option_state(key, resource, power, availability='unknown'):
    spec = OPTION_SPECS[key]
    item = {'label':spec['label'],'supported':False if availability=='unsupported' else None,
            'value':None,'choices':[],'writable':False,'reason':
            '이 기기에서 지원하지 않습니다.' if availability=='unsupported' else '조회하지 못했습니다. 상태를 다시 조회하세요.'}
    if not isinstance(resource,dict):
        return item
    item['supported'] = True
    value = resource.get(PREFIX+spec['field'])
    item['value'] = value if isinstance(value,str) and value in spec['values'] else None
    supported_field = spec.get('supported')
    advertised = resource.get(PREFIX+supported_field) if supported_field else None
    if advertised is None and spec['values']==('On','Off'):
        advertised = list(spec['values'])
    choices = [v for v in advertised if isinstance(v,str) and v in spec['values']] if isinstance(advertised,list) else []
    item['choices'] = list(dict.fromkeys(choices))
    conditions = [resource.get(PREFIX+'displaycondition')]
    if spec.get('condition'):
        conditions.append(resource.get(PREFIX+spec['condition']))
    interfaces = resource.get('if')
    if item['value'] is None or not choices:
        item['reason'] = '현재값 또는 지원 설정값을 확인하지 못했습니다.'
    elif not isinstance(interfaces,list) or 'oic.if.a' not in interfaces:
        item['reason'] = '조회만 가능한 항목입니다.'
    elif any(c is not None and c not in ('Enable','Enabled','enable','enabled') for c in conditions):
        item['reason'] = '기기의 현재 상태에서 설정이 비활성화되어 있습니다.'
    elif spec['needs_power'] and power is not True:
        item['reason'] = '전원을 켠 뒤 설정할 수 있습니다.'
    else:
        item.update(writable=True,reason='')
    return item


def normalize_options(resources, power, unavailable=None):
    unavailable = unavailable or {}
    return {key:option_state(key,resources.get(spec['path']),power,unavailable.get(spec['path'],'unknown'))
            for key,spec in OPTION_SPECS.items()}


def read_options(read, identity, power):
    resources, unavailable, errors = {}, {}, {}
    for path in OPTION_PATHS:
        try:
            result = read('/'+identity+path,timeout=1.5)
            if not isinstance(result,dict):
                raise ValueError()
            resources[path] = result
        except ResourceNotFound:
            unavailable[path] = 'unsupported'
        except Exception:
            errors['option'+path] = '추가 설정을 조회하지 못했습니다.'
    return normalize_options(resources,power,unavailable), errors


def skipped_options():
    options = normalize_options({},False)
    for option in options.values():
        option['reason'] = '추가 설정을 펼치면 조회합니다.'
    return options


def demo_options(power, values=None):
    values = values or {}
    resources = {}
    for key,spec in OPTION_SPECS.items():
        raw = resources.setdefault(spec['path'],{'if':['oic.if.a']})
        raw[PREFIX+spec['field']] = values.get(key,'0' if key=='fan_speed' else 'Fix' if key=='wind_direction' else 'On' if key=='auto_dry' else 'Off')
        if spec.get('supported'):
            raw[PREFIX+spec['supported']] = list(spec['values'])
    return normalize_options(resources,power)
