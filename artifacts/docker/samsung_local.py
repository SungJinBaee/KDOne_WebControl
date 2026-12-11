"""Short-lived Samsung OCF/PSK sessions with per-device validated controls."""
import copy
import hashlib
import ipaddress
import json
import math
import socket
import threading
import time
import uuid
import logging
from contextlib import contextmanager

from config_store import ConfigError
from errors import HubError
from samsung_options import OPTION_SPECS, OPTION_PATHS, PREFIX, ResourceNotFound, option_state, read_options, demo_options, skipped_options


logger = logging.getLogger(__name__)
KITCHEN = "8df1d584-9b3c-06ca-d2bb-000001200004"
CONTROL_MODES = ("Auto", "Cool", "Dry", "Wind")
DISPLAY_NAMES = {'소현에어컨':'침실2에어컨','가현에어컨':'침실3에어컨'}
DISPLAY_ORDER = ('거실에어컨','주방에어컨','안방에어컨','침실2에어컨','침실3에어컨')


def validate_control(action, demo=False):
    if not isinstance(action, dict):
        raise HubError("제어 요청 형식을 확인하세요.")
    identity = action.get("device_id")
    if demo:
        valid = identity in tuple("demo-" + str(i) for i in range(5))
    else:
        try:
            valid = isinstance(identity, str) and str(uuid.UUID(identity)) == identity
        except (ValueError, TypeError, AttributeError):
            valid = False
    if not valid:
        raise HubError("올바른 실내기 ID가 필요합니다.")
    field, value = action.get("field"), action.get("value")
    if field == "power" and type(value) is bool:
        return field, value
    if field == "mode" and isinstance(value, str) and value in CONTROL_MODES:
        return field, value
    if field == "temperature" and number(value) is not None and float(value).is_integer():
        return field, float(value)
    if isinstance(field,str) and field in OPTION_SPECS and isinstance(value,str) and value in OPTION_SPECS[field]['values']:
        return field, value
    raise HubError("허용되지 않은 제어 항목 또는 값입니다.")


@contextmanager
def local_step(label):
    try:
        yield
    except HubError:
        raise
    except Exception as error:
        kind = type(error).__name__
        logger.warning("local_read_failed stage=%s error_type=%s", label, kind)
        raise HubError(f"로컬 조회 실패: {label} 단계 ({kind}).", 502) from None


def local_config(store):
    data = store.read("samsung_local.json")
    if not data:
        return None
    try:
        address = ipaddress.IPv4Address(data["host"])
        if not address.is_private or address.is_loopback or address.is_multicast or address.is_unspecified:
            raise ValueError()
        device_id = str(uuid.UUID(data["device_id"]))
        identity = uuid.UUID(data["psk_identity"]).bytes
        key = bytes.fromhex(data["psk_key_hex"])
        if len(key) not in (16, 32):
            raise ValueError()
        names = data.get("device_names", {})
        if not isinstance(names, dict) or len(names) > 32:
            raise ValueError()
        for ident, name in names.items():
            uuid.UUID(ident)
            if not isinstance(name, str) or not name.strip() or len(name) > 100:
                raise ValueError()
    except (KeyError, TypeError, ValueError, AttributeError):
        raise ConfigError("samsung_local.json의 IP·기기 ID·PSK·기기 이름 형식을 확인하세요.") from None
    return {"host": str(address), "device_id": device_id, "identity": identity, "key": key,
            "names": {str(uuid.UUID(ident)): name for ident, name in names.items()}}


def number(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def normalize_states(identity, properties, errors):
    temperature = properties.get("temperature", {})
    modes = properties.get("mode", {})
    def field(data, name):
        return data.get("x.com.samsung.da." + name, data.get(name))
    mode = field(modes, "modes")
    mode = mode[0] if isinstance(mode, list) and mode else None
    supported = field(modes, "supportedModes")
    power = properties.get("power", {}).get("value")
    device = {"id": identity, "provider": "samsung_local", "name": "에어컨 " + identity[-6:],
            "current_temperature": number(field(temperature, "current")),
            "target_temperature": number(field(temperature, "desired")),
            "minimum": number(field(temperature, "minimum")), "maximum": number(field(temperature, "maximum")),
            "step": number(field(temperature, "increment")),
            "unit": "℃" if field(temperature, "unit") == "Celsius" else None,
            "power": power if type(power) is bool else None,
            "mode": mode if isinstance(mode, str) else None,
            "supported_modes": [value for value in supported if isinstance(value, str)][:20] if isinstance(supported, list) else [],
            "errors": errors, "updated": time.time() if properties else None}
    standard = properties.get("target_ocf", {})
    if standard.get("units") == "C" and number(standard.get("temperature")) is not None:
        device["target_temperature"] = standard["temperature"]
        device["unit"] = "℃"
        bounds = standard.get("range")
        if isinstance(bounds, list) and len(bounds) == 2 and all(number(value) is not None for value in bounds):
            device["minimum"] = max(bounds[0], device["minimum"]) if device["minimum"] is not None else bounds[0]
            device["maximum"] = min(bounds[1], device["maximum"]) if device["maximum"] is not None else bounds[1]
    device["temperature_writable"] = (standard.get("units") == "C" and "oic.if.a" in standard.get("if", [])
                                      and number(standard.get("temperature")) is not None
                                      and device["minimum"] is not None and device["maximum"] is not None
                                      and device["minimum"] <= device["maximum"] and device["step"] == 1)
    return device


class SamsungLocalClient:
    @contextmanager
    def connection(self, config):
        # Imports are lazy: demo, login and cached state do not initialize DTLS.
        with local_step("라이브러리 로드"):
            import cbor2
            from smartthings_local.protocol.auth import PskAuth
            from smartthings_local.protocol.dtls_session import DtlsCoapSession
            from smartthings_local.protocol.ocf_discovery import discover_ocf_secure_ports
            from smartthings_local.protocol.dtls_probe import probe_dtls_ports

        with local_step("보안 포트 탐색"):
            discovery = discover_ocf_secure_ports(config["host"], timeout=3, retries=0, family=socket.AF_INET)
        if not discovery.ports:
            raise HubError("Wi-Fi 킷의 보안 포트를 찾지 못했습니다. NAS 네트워크와 기기 IP를 확인하세요.", 502)
        with local_step("DTLS 응답 확인"):
            live = probe_dtls_ports(config["host"], discovery.ports, timeout=2, retries=0, family=socket.AF_INET)
        if live.selected_port is None:
            raise HubError("Wi-Fi 킷의 보안 통신 응답을 확인하지 못했습니다.", 502)
        with local_step("PSK 세션 준비"):
            session = DtlsCoapSession(config["host"], live.selected_port,
                                      auth=PskAuth(identity=config["identity"], key=config["key"]),
                                      rate_limit_rps=3, write_max_attempts=1, family=socket.AF_INET)
        try:
            with local_step("PSK 연결"):
                session.connect(timeout=8)
                session.start_reader()
            def read(path, timeout=3):
                kwargs = {'query':('if=oic.if.baseline',)} if any(path.endswith(p) for p in OPTION_PATHS) else {}
                code, blob = session.get(path.strip("/").split("/"), timeout=timeout,
                                         max_payload_bytes=65536, max_blocks=128, **kwargs)
                if code != 0x45:
                    if code == 0x84:
                        raise ResourceNotFound()
                    raise HubError(f"기기 조회가 거절됐습니다 (CoAP {code >> 5}.{code & 31:02d}).", 502)
                return cbor2.loads(blob)
            with local_step("기기 ID 조회"):
                identity = read("/oic/d", timeout=5)
            if not isinstance(identity, dict) or identity.get("di", "").lower() != config["device_id"]:
                raise HubError("연결된 Wi-Fi 킷의 기기 ID가 설정과 다릅니다.", 409)
            yield session, read, cbor2
        finally:
            try:
                session.close()
            except Exception as error:
                # A close failure must not hide the original read outcome.
                logger.warning("local_close_failed error_type=%s", type(error).__name__)


    @staticmethod
    def device_ids(read):
        # Match the hardware-verified diagnostic: obtain the list from the hub batch.
        # The kit can answer /device/0 while direct subdevices reads time out.
        with local_step("실내기 목록 조회"):
            root = read("/device/0", timeout=8)
            representations = [entry["rep"] for entry in root
                               if isinstance(entry, dict) and entry.get("href") == "/subdevices/vs/0"
                               and isinstance(entry.get("rep"), dict)] if isinstance(root, list) else []
            raw_ids = next((rep.get("x.com.samsung.da.subdeviceIdList") for rep in representations), None)
            if raw_ids is None:
                direct = read("/subdevices/vs/0")
                raw_ids = direct.get("x.com.samsung.da.subdeviceIdList") if isinstance(direct, dict) else None
        if not isinstance(raw_ids, list) or len(raw_ids) > 16:
            raise HubError("실내기 목록 형식을 확인하지 못했습니다.", 502)
        ids = []
        for raw in raw_ids:
            try:
                ident = str(uuid.UUID(raw))
            except (ValueError, TypeError, AttributeError):
                raise HubError("실내기 ID 형식이 올바르지 않습니다.", 502) from None
            if ident not in ids:
                ids.append(ident)
        return ids

    def read(self, config):
        with self.connection(config) as (_, read, _codec):
            ids = self.device_ids(read)
            deadline = time.monotonic() + 45
            def bounded_read(path, timeout=3):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise HubError("조회 제한 시간이 지났습니다.", 504)
                return read(path, timeout=min(timeout, remaining))
            devices=[]
            for ident in ids:
                errors={}
                try:
                    power=bounded_read('/'+ident+'/power/0')
                    if not isinstance(power,dict) or type(power.get('value')) is not bool:raise ValueError()
                except Exception:
                    power={};errors['power']='전원 상태를 조회하지 못했습니다.'
                device=normalize_states(ident,{'power':power},errors)
                device.update(options=skipped_options(),options_loaded=False)
                devices.append(device)
            return devices

    def read_unit_options(self, config, ident, verified_ids=None):
        with self.connection(config) as (_,read,_codec):
            # The service supplies its previously verified snapshot only while
            # the kit/credentials fingerprint still matches. Keep the kit ID
            # check in connection(), without fetching the large hub batch again.
            ids = self.device_ids(read) if verified_ids is None else verified_ids
            if ident not in ids:
                raise HubError('선택한 실내기를 연결된 킷에서 확인하지 못했습니다.',409)
            device = self.read_device(read,ident)
            power = device['power']
            if type(power) is not bool:
                raise HubError('선택한 실내기의 전원 상태를 확인하지 못했습니다.',409)
            options,errors = read_options(read,ident,power)
            device['errors'].update(errors)
            return {'device':device,'options':options,'errors':device['errors'],'power':power,'options_updated':time.time()}

    @staticmethod
    def read_device(read, ident, include_options=False):
        properties, errors = {}, {}
        fields = [("power", "/power/0"), ("temperature", "/temperatures/indoor/vs/0"), ("mode", "/mode/vs/0")]
        fields.append(("target_ocf", "/temperature/desired/0"))
        for field, path in fields:
            try:
                value = read("/" + ident + path)
                if not isinstance(value, dict):
                    raise ValueError()
                properties[field] = value
            except Exception:
                errors[field] = "조회하지 못했습니다. 다시 새로고침해 주세요."
        device = normalize_states(ident, properties, errors)
        device['options'] = skipped_options()
        device['options_loaded'] = False
        if include_options and device['power'] is True:
            device['options'], extra_errors = read_options(read,ident,device['power'])
            device['errors'].update(extra_errors)
            device['options_loaded'] = True
        return device

    def control(self, config, action, previous=None):
        field, value = validate_control(action)
        ident = action["device_id"]
        if ident not in config.get("names", {}):
            raise HubError("설정 파일에 이름을 등록한 실내기만 제어할 수 있습니다.", 409)
        with self.connection(config) as (session, read, codec):
            if ident not in self.device_ids(read):
                raise HubError("연결된 킷에서 선택한 실내기를 확인하지 못했습니다.", 409)
            base = "/" + ident
            device = copy.deepcopy(previous) if isinstance(previous,dict) and previous.get('id')==ident else self.read_device(read,ident)
            device.setdefault('options',skipped_options())
            device.setdefault('errors',{})
            power = read(base + "/power/0").get("value")
            if type(power) is not bool:
                raise HubError("현재 전원 상태를 확인하지 못했습니다.", 409)
            device['power'] = power
            if field not in OPTION_SPECS and field != "power" and power is not True:
                raise HubError("먼저 해당 에어컨 전원을 켜 주세요. 꺼진 상태에서는 설정을 변경하지 않습니다.", 409)
            observed_resource = None
            def observed(path):
                nonlocal observed_resource
                resource = read(base+path)
                if not isinstance(resource,dict):
                    raise ValueError()
                observed_resource = resource
                return resource
            if field == "power":
                path, body = "/power/vs/0", {"x.com.samsung.da.power": "On" if value else "Off"}
                observe = lambda: observed('/power/0').get("value")
                matches = lambda current: current is value
            elif field == "mode":
                modes = read(base + "/mode/vs/0")
                if value not in modes.get("x.com.samsung.da.supportedModes", []):
                    raise HubError("기기가 해당 모드를 지원하지 않습니다.", 409)
                path, body = "/mode/vs/0", {"x.com.samsung.da.modes": [value]}
                observe = lambda: observed('/mode/vs/0').get("x.com.samsung.da.modes")
                matches = lambda current: current == [value]
            elif field in OPTION_SPECS:
                spec = OPTION_SPECS[field]
                raw = read(base+spec['path'])
                available = option_state(field,raw,power)
                if not available['writable'] or value not in available['choices']:
                    raise HubError(available['reason'] or '기기가 해당 설정값을 지원하지 않습니다.',409)
                path, body = spec['path'], {PREFIX+spec['field']:value}
                observe = lambda: observed(path).get(PREFIX+spec['field'])
                matches = lambda current: isinstance(current,str) and current==value
            else:
                mode = read(base + "/mode/vs/0").get("x.com.samsung.da.modes")
                if mode != ["Cool"]:
                    raise HubError("설정 온도 변경은 전원이 켜진 냉방 모드에서 지원합니다.", 409)
                standard = read(base + "/temperature/desired/0")
                vendor = read(base + "/temperatures/indoor/vs/0")
                bounds = standard.get("range")
                if (standard.get("units") != "C" or "oic.if.a" not in standard.get("if", [])
                        or not isinstance(bounds, list) or len(bounds) != 2
                        or any(number(item) is None for item in bounds)
                        or number(vendor.get("x.com.samsung.da.minimum")) is None
                        or number(vendor.get("x.com.samsung.da.maximum")) is None
                        or vendor.get("x.com.samsung.da.increment") != 1):
                    raise HubError("기기의 온도 제어 범위를 확인하지 못했습니다.", 409)
                low = max(bounds[0], vendor["x.com.samsung.da.minimum"])
                high = min(bounds[1], vendor["x.com.samsung.da.maximum"])
                if not low <= value <= high:
                    raise HubError("기기의 설정 온도 범위를 벗어났습니다.")
                path, body = "/temperature/desired/0", {"temperature": value}
                observe = lambda: observed('/temperature/desired/0').get("temperature")
                matches = lambda current: number(current) is not None and abs(current - value) < 0.001
            warning = None
            confirmed = False
            try:
                code, _ = session.post((base + path).strip("/").split("/"), codec.dumps(body),
                                       query=("if=oic.if.a",), timeout=5)
                if code >> 5 != 2:
                    warning = f"제어 요청이 거절됐습니다 (CoAP {code >> 5}.{code & 31:02d})."
            except Exception:
                warning = "전송 결과를 확인하지 못했습니다. 자동 재전송하지 않았습니다. 실제 상태를 확인하세요."
            # A successful response is not proof of a changed device. Read back without retrying POST.
            for delay in (0, 0.5, 1, 2):
                if delay:
                    time.sleep(delay)
                try:
                    if matches(observe()):
                        confirmed = True
                        break
                except Exception:
                    pass
            error_key = 'option'+path if field in OPTION_SPECS else 'target_ocf' if field=='temperature' else field
            if observed_resource is not None:
                device['errors'].pop(error_key,None)
            else:
                device['errors'][error_key] = '설정 변경 후 값을 조회하지 못했습니다.'
            if field in OPTION_SPECS:
                device['options'][field] = option_state(field,observed_resource,power)
            elif field=='power':
                actual = observed_resource.get('value') if observed_resource else None
                device['power'] = actual if type(actual) is bool else None
                if device['power'] is True:
                    device['options'] = skipped_options()
                    device['options_loaded'] = False
                else:
                    device['options'] = skipped_options()
                    device['options_loaded'] = False
                    device['errors'] = {k:v for k,v in device['errors'].items() if not k.startswith('option/')}
            elif field=='mode':
                modes = (observed_resource or {}).get('x.com.samsung.da.modes')
                device['mode'] = modes[0] if isinstance(modes,list) and modes and isinstance(modes[0],str) else None
                device['options'] = skipped_options()
                device['options_loaded'] = False
                device['errors'] = {k:v for k,v in device['errors'].items() if not k.startswith('option/')}
                # Hardware stores a separate target per mode (e.g. Wind 24/Cool 27).
                # Refresh that dependent value only; do not fetch option resources.
                try:
                    target = read(base+'/temperature/desired/0')
                    actual_target = number(target.get('temperature')) if isinstance(target,dict) else None
                    if actual_target is None:
                        raise ValueError()
                    device['target_temperature'] = actual_target
                    device['errors'].pop('target_ocf',None)
                except Exception:
                    device['target_temperature'] = None
                    device['errors']['target_ocf'] = '모드 변경 후 설정 온도를 확인하지 못했습니다.'
            else:
                device['target_temperature'] = number((observed_resource or {}).get('temperature'))
            device['last_control_updated'] = time.time()
            device['last_control_field'] = field
            latest = (device['options'].get(field,{}).get('value') if field in OPTION_SPECS else
                      {"power":device["power"],"mode":[device["mode"]],"temperature":device["target_temperature"]}[field])
            confirmed = confirmed and matches(latest)
            if confirmed:
                warning = None
            elif not warning:
                warning = "요청은 전송했지만 설정 반영을 확인하지 못했습니다. 새로고침으로 확인해 주세요."
            return {"confirmed": confirmed, "warning": warning, "device": device}


class SamsungLocalService:
    def __init__(self, store, demo=False, client=None):
        self.store, self.demo = store, demo
        self.client = client or SamsungLocalClient()
        self.lock = threading.RLock()
        self.snapshot = []
        self.connected = False
        self.updated = None
        self.error = ""
        self.fingerprint = None
        self.query_seconds = None
        self.demo_option_values = {}

    @staticmethod
    def signature(config):
        return hashlib.sha256(config["host"].encode() + config["device_id"].encode() + config["identity"] + config["key"]).digest()

    def state(self):
        with self.lock:
            config = local_config(self.store)
            if not self.demo and self.connected and (not config or self.signature(config) != self.fingerprint):
                self.disconnect()
            devices = copy.deepcopy(self.snapshot)
            if config and not self.demo:
                for device in devices:
                    device["name"] = config["names"].get(device["id"], device["name"])
            for device in devices:
                device['name']=DISPLAY_NAMES.get(device['name'],device['name'])
                device["controllable"] = (self.demo or bool(config and device["id"] in config["names"])) and type(device["power"]) is bool
                device["control_modes"] = [mode for mode in CONTROL_MODES if mode in device["supported_modes"]] if device["controllable"] else []
                device["temperature_controllable"] = device["controllable"] and device.get("temperature_writable", False)
                for option in device.get('options',{}).values():
                    option['controllable'] = device['controllable'] and device['power'] is True and option['writable']
            devices.sort(key=lambda item: DISPLAY_ORDER.index(item['name']) if item['name'] in DISPLAY_ORDER else len(DISPLAY_ORDER))
            return {"implemented": True, "mode": "local_psk", "configured": bool(config),
                    "connected": self.connected, "updated": self.updated, "error": self.error,
                    "query_seconds": self.query_seconds,
                    "partial": any(device["errors"] for device in devices), "devices": devices}

    def connect(self):
        # Non-blocking lock prevents two browsers from creating parallel sessions.
        if not self.lock.acquire(blocking=False):
            raise HubError("상태 조회 중입니다. 완료 후 다시 시도하세요.", 409)
        try:
            config = local_config(self.store)
            if not self.demo and not config:
                raise HubError("config/samsung_local.json에 로컬 연결 설정이 필요합니다.", 409)
            try:
                started = time.monotonic()
                if self.demo:
                    devices = []
                    for i, name in enumerate(("침실2에어컨", "침실3에어컨", "안방에어컨", "거실에어컨", "주방에어컨")):
                        device = normalize_states("demo-" + str(i), {"power": {"value": False}}, {})
                        device["name"] = name
                        device['options'] = skipped_options()
                        device['options_loaded'] = False
                        devices.append(device)
                else:
                    devices = self.client.read(config)
            except Exception as error:
                self.disconnect()
                self.error = str(error) if isinstance(error, HubError) else "로컬 조회에 실패했습니다. 네트워크·PSK 설정과 기기 상태를 확인하세요."
                raise HubError(self.error, error.status if isinstance(error, HubError) else 502) from None
            self.snapshot, self.connected, self.updated, self.error = devices, True, time.time(), ""
            self.query_seconds = round(time.monotonic() - started, 2)
            self.fingerprint = self.signature(config) if config else None
            return self.state()
        finally:
            self.lock.release()

    def refresh(self, automatic=False):
        if not self.lock.acquire(blocking=False):
            raise HubError('상태 조회 중입니다. 완료 후 다시 시도하세요.',409)
        try:
            if automatic:
                cached=self.state()
                if cached['connected'] and cached['updated'] is not None and 0<=time.time()-cached['updated']<60:
                    return cached
            return self.connect()
        finally:self.lock.release()

    def options(self, ident):
        validate_control({'device_id':ident,'field':'power','value':False},demo=self.demo)
        if not self.lock.acquire(blocking=False):
            raise HubError('다른 조회 또는 제어가 진행 중입니다. 완료 후 다시 시도하세요.',409)
        try:
            config=local_config(self.store)
            if not self.connected or (not self.demo and (not config or self.signature(config)!=self.fingerprint)):
                self.disconnect()
                raise HubError('먼저 기본 상태를 조회하세요.',409)
            device=next((item for item in self.snapshot if item['id']==ident),None)
            if device is None:
                raise HubError('기본 상태 목록에서 확인한 실내기만 조회할 수 있습니다.',409)
            if self.demo:
                if device['mode'] is None:
                    index=int(ident[-1])
                    detail=normalize_states(ident,{'power':{'value':device['power']},
                        'temperature':{'current':[26.8,26.2,24.7,28.7,26.7][index],'desired':24,'unit':'Celsius','minimum':18,'maximum':30,'increment':1},
                        'target_ocf':{'temperature':24,'units':'C','if':['oic.if.a'],'range':[18,30]},
                        'mode':{'modes':['Wind'],'supportedModes':list(CONTROL_MODES)}},{})
                    detail['name']=device['name'];device.update(detail)
                result={'options':demo_options(device['power'],self.demo_option_values.get(ident,{})),
                        'errors':{},'power':device['power'],'options_updated':time.time()}
            else:
                try:
                    result=self.client.read_unit_options(config,ident,verified_ids=tuple(item['id'] for item in self.snapshot))
                except HubError:
                    raise
                except Exception:
                    raise HubError('선택한 실내기의 추가 설정을 조회하지 못했습니다.',502) from None
            if 'device' in result:
                device.update(result['device'])
            device['options']=result['options']
            device['power']=result['power']
            device['options_updated']=result['options_updated']
            device['options_loaded']=True
            device['errors']={k:v for k,v in device['errors'].items() if not k.startswith('option/')}
            device['errors'].update(result['errors'])
            return {'message':'선택한 실내기의 추가 설정을 조회했습니다.','device_id':ident}
        finally:
            self.lock.release()

    def control(self, action):
        field, value = validate_control(action, demo=self.demo)
        if not self.lock.acquire(blocking=False):
            raise HubError("다른 조회 또는 제어가 진행 중입니다. 완료 후 다시 시도하세요.", 409)
        try:
            config = local_config(self.store)
            if not self.connected or (not self.demo and (not config or self.signature(config) != self.fingerprint)):
                self.disconnect()
                raise HubError("먼저 로컬 상태 조회를 실행하세요.", 409)
            if self.demo:
                device = next(item for item in self.snapshot if item["id"] == action["device_id"])
                if field not in OPTION_SPECS and field != "power" and not device["power"]:
                    raise HubError("먼저 전원을 켜 주세요.", 409)
                if field == "temperature" and (device["mode"] != "Cool" or not 18 <= value <= 30):
                    raise HubError("냉방 모드에서 18~30℃ 범위로 설정하세요.", 409)
                values = dict(self.demo_option_values.get(device['id'],{}))
                if field in OPTION_SPECS:
                    option = device['options'][field]
                    if not option['writable'] or value not in option['choices']:
                        raise HubError(option['reason'] or '지원하지 않는 설정값입니다.',409)
                    values[field] = value
                    self.demo_option_values[device['id']]=values
                else:
                    device[{"temperature": "target_temperature"}.get(field, field)] = value
                if field in ('power','mode'):
                    device['options'] = skipped_options()
                    device['options_loaded'] = False
                    if field=='power' and device['power']:device['updated']=time.time()
                elif field in OPTION_SPECS:
                    device['options'][field] = demo_options(device['power'],values)[field]
                device['last_control_updated']=time.time()
                device['last_control_field']=field
                result = {"confirmed": True, "warning": None, "device": copy.deepcopy(device)}
            else:
                ident = action["device_id"]
                if ident not in config["names"] or not any(item["id"] == ident for item in self.snapshot):
                    raise HubError("목록에서 확인되고 이름이 등록된 실내기만 제어할 수 있습니다.", 409)
                try:
                    previous = next(item for item in self.snapshot if item['id']==ident)
                    result = self.client.control(config, action, previous=previous)
                except HubError:
                    raise
                except Exception:
                    raise HubError("제어 처리 결과를 확인하지 못했습니다. 자동 재전송하지 않았습니다. 상태를 새로 조회하세요.", 502) from None
                self.snapshot = [result["device"] if item["id"] == ident else item for item in self.snapshot]
            self.error = result["warning"] or ""
            return {"confirmed": result["confirmed"], "warning": result["warning"],
                    "message": "설정 반영을 확인했습니다." if result["confirmed"] else "실제 상태를 다시 확인해 주세요."}
        finally:
            self.lock.release()

    def disconnect(self):
        with self.lock:
            self.snapshot, self.connected, self.updated, self.error, self.fingerprint = [], False, None, "", None
            self.query_seconds = None
