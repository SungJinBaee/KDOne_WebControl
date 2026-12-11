"""Persistent manual cooling sequences. One worker, no replay of uncertain writes."""
import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path

from errors import HubError
from samsung_local import validate_control, local_config


class CoolingShortcuts:
    def __init__(self, path, service):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.service = service
        self.lock = threading.RLock()
        self.execution = threading.Lock()
        self.stop = threading.Event()
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS shortcuts(id TEXT PRIMARY KEY,name TEXT NOT NULL,steps TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,shortcut_id TEXT,name TEXT,steps TEXT,
                position INTEGER DEFAULT 0,status TEXT,due REAL,error TEXT,updated REAL);
        ''')
        with self.db:
            self.db.execute("UPDATE runs SET status='failed',error='실행 중 서버가 재시작되었습니다. 기기 상태를 확인하세요.' WHERE status='running'")

    def _active(self):
        return self.db.execute("SELECT id FROM runs WHERE status IN ('pending','running','waiting') LIMIT 1").fetchone()

    def list(self):
        with self.lock:
            items=[]
            for row in self.db.execute('SELECT * FROM shortcuts ORDER BY rowid'):
                last=self.db.execute('SELECT id,status,error,updated FROM runs WHERE shortcut_id=? ORDER BY updated DESC,rowid DESC LIMIT 1',(row['id'],)).fetchone()
                items.append({'id':row['id'],'name':row['name'],'steps':json.loads(row['steps']), 'last_run':dict(last) if last else None})
            return {'items':items,'active':bool(self._active())}

    def clean(self, name, steps):
        if not isinstance(name,str) or not name.strip() or len(name)>60:
            raise HubError('단축 기능 이름을 1~60자로 입력하세요.')
        if not isinstance(steps,list) or not 1<=len(steps)<=30 or not isinstance(steps[-1],dict) or steps[-1].get('type')!='action':
            raise HubError('마지막 행은 기기 동작으로 지정하고 1~30개 행을 입력하세요.')
        config=local_config(self.service.store)
        allowed={f'demo-{i}' for i in range(5)} if self.service.demo else set(config['names']) if config else set()
        cleaned=[]; total=0
        for step in steps:
            if not isinstance(step,dict):
                raise HubError('동작 형식을 확인하세요.')
            if step.get('type')=='wait':
                minutes=step.get('minutes')
                if type(minutes) is not int or not 1<=minutes<=1440:
                    raise HubError('대기는 1~1440분 정수로 지정하세요.')
                total+=minutes
                if total>1440:raise HubError('전체 대기는 24시간 이내로 지정하세요.')
                cleaned.append({'type':'wait','minutes':minutes})
            elif step.get('type')=='action':
                action=step.get('action');field,value=validate_control(action,demo=self.service.demo)
                if field=='temperature' and not 16<=value<=30:raise HubError('설정 온도는 16~30℃ 범위로 입력하세요.')
                if action['device_id'] not in allowed:raise HubError('설정에 등록된 에어컨만 선택하세요.')
                cleaned.append({'type':'action','action':{'device_id':action['device_id'],'field':field,'value':value}})
            else:raise HubError('지원하지 않는 행입니다.')
        return name.strip(),cleaned

    def save(self, name, steps, identity=None):
        if identity is not None and (not isinstance(identity,str) or len(identity)!=32):raise HubError('단축 기능 ID를 확인하세요.')
        name,steps=self.clean(name,steps)
        with self.lock,self.db:
            if self._active():raise HubError('단축 기능 실행이 끝난 뒤 수정하세요.',409)
            if identity:
                if not self.db.execute('SELECT id FROM shortcuts WHERE id=?',(identity,)).fetchone():raise HubError('단축 기능을 찾지 못했습니다.',404)
                self.db.execute('UPDATE shortcuts SET name=?,steps=? WHERE id=?',(name,json.dumps(steps),identity))
            else:
                if self.db.execute('SELECT count(*) FROM shortcuts').fetchone()[0]>=50:raise HubError('단축 기능은 최대 50개까지 저장할 수 있습니다.')
                identity=uuid.uuid4().hex
                self.db.execute('INSERT INTO shortcuts VALUES(?,?,?)',(identity,name,json.dumps(steps)))
        return identity

    def delete(self, identity):
        with self.lock,self.db:
            if self._active():raise HubError('단축 기능 실행이 끝난 뒤 삭제하세요.',409)
            if not self.db.execute('DELETE FROM shortcuts WHERE id=?',(identity,)).rowcount:raise HubError('단축 기능을 찾지 못했습니다.',404)

    def run(self, identity):
        with self.lock,self.db:
            if self._active():raise HubError('다른 냉방 단축 기능이 실행 중입니다.',409)
            row=self.db.execute('SELECT * FROM shortcuts WHERE id=?',(identity,)).fetchone()
            if not row:raise HubError('단축 기능을 찾지 못했습니다.',404)
            self.clean(row['name'],json.loads(row['steps']))
            identity_run=uuid.uuid4().hex;now=time.time()
            self.db.execute("INSERT INTO runs(id,shortcut_id,name,steps,status,due,updated) VALUES(?,?,?,?,'pending',?,?)",(identity_run,identity,row['name'],row['steps'],now,now))
            return identity_run

    def tick(self, now=None):
        if not self.execution.acquire(blocking=False):return
        try:
            now=time.time() if now is None else now
            with self.lock,self.db:
                row=self.db.execute("SELECT * FROM runs WHERE status IN ('pending','waiting') AND due<=? ORDER BY due LIMIT 1",(now,)).fetchone()
                if row is None:return
                self.db.execute("UPDATE runs SET status='running',updated=? WHERE id=?",(time.time(),row['id']))
            try:
                if row['status']=='pending' or not self.service.connected:
                    self.service.connect()
                steps=json.loads(row['steps']);index=row['position'];step=steps[index]
                if step['type']=='wait':
                    status='waiting';due=now+step['minutes']*60
                else:
                    action=step['action']
                    if action['field']!='power':self.service.options(action['device_id'])
                    result=self.service.control(action)
                    if not result.get('confirmed'):raise HubError(result.get('warning') or '기기 설정 반영을 확인하지 못했습니다. 자동 재전송하지 않았습니다.')
                    status='waiting';due=max(now,time.time())
                index+=1
                if index==len(steps):status='done'
                with self.lock,self.db:
                    self.db.execute('UPDATE runs SET status=?,position=?,due=?,updated=? WHERE id=?',(status,index,due,time.time(),row['id']))
            except Exception as error:
                message=str(error) if isinstance(error,HubError) else '단축 기능 실행에 실패했습니다. 기기 상태를 확인하세요.'
                with self.lock,self.db:
                    self.db.execute("UPDATE runs SET status='failed',error=?,updated=? WHERE id=?",(message,time.time(),row['id']))
        finally:self.execution.release()

    def start(self):
        def work():
            while not self.stop.wait(1):
                self.tick()
        self.thread=threading.Thread(target=work,name='cooling-shortcuts',daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()
        if hasattr(self,'thread'):self.thread.join(timeout=45)
        if not hasattr(self,'thread') or not self.thread.is_alive():
            with self.lock:self.db.close()
