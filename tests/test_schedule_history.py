import json
import pytest
from home_service import HomeService,HomeError
from schedules import Schedules


def test_history_pages_include_older_than_200_and_do_not_drop_active(tmp_path):
    jobs=Schedules(tmp_path/'history.sqlite3',HomeService(demo=True))
    try:
        with jobs.db:
            for index in range(205):
                jobs.db.execute('INSERT INTO jobs(id,label,due,action,status) VALUES(?,?,?,?,?)',
                    (f'{index:032x}',f'job {index}',index,json.dumps({'field':'OnOffStatus','value':'Off'}),'done'))
        first=jobs.history(1);last=jobs.history(11)
        assert first['total']==205 and first['pages']==11 and len(first['items'])==20
        assert len(last['items'])==5 and last['items'][-1]['label']=='job 0'
        identities=[row['id'] for page in range(1,12) for row in jobs.history(page)['items']]
        assert len(set(identities))==205
        assert jobs.history(999)['page']==11
        with pytest.raises(HomeError):jobs.history(0)
    finally:jobs.close()
