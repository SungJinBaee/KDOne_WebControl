"""Isolated paged schedule history; never connects to household devices."""
import json
import sys
import tempfile
import threading
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from playwright.sync_api import sync_playwright,expect
from werkzeug.serving import make_server
from webapp import create_app


def main():
    with tempfile.TemporaryDirectory() as directory:
        app=create_app({'DEMO':True,'TESTING':True,'START_SCHEDULER':False,'CONFIG_DIR':directory,'DATA_DIR':directory})
        jobs=app.extensions['jobs']
        with jobs.db:
            for index in range(25):
                jobs.db.execute('INSERT INTO jobs(id,label,due,action,status) VALUES(?,?,?,?,?)',
                    (f'{index:032x}',f'History {index}',index,json.dumps({'field':'OnOffStatus','value':'Off'}),'done'))
        server=make_server('127.0.0.1',0,app,threaded=True)
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        errors=[]
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(channel='msedge',headless=True)
                for width in (1440,390):
                    page=browser.new_page(viewport={'width':width,'height':900})
                    page.on('pageerror',lambda error:errors.append(str(error)))
                    page.goto(f'http://127.0.0.1:{server.server_port}')
                    page.locator('[data-tab=schedules]').click()
                    expect(page.locator('#jobs-history-dialog')).not_to_be_visible()
                    page.locator('#jobs-history-open').click()
                    expect(page.locator('#jobs-list .job')).to_have_count(20)
                    expect(page.locator('#jobs-history-page')).to_contain_text('1 / 2')
                    expect(page.locator('#jobs-history-prev')).to_be_disabled()
                    page.locator('#jobs-history-next').click()
                    expect(page.locator('#jobs-list .job')).to_have_count(5)
                    expect(page.locator('#jobs-history-next')).to_be_disabled()
                    page.locator('#jobs-history-prev').click()
                    expect(page.locator('#jobs-list .job')).to_have_count(20)
                    page.locator('#jobs-history-close').click()
                    expect(page.locator('#jobs-history-dialog')).not_to_be_visible()
                    assert not page.evaluate('document.documentElement.scrollWidth>innerWidth')
                    page.close()
                browser.close()
            assert not errors,errors
            print('PASS: separate history dialog, 20-row pages, desktop/mobile')
        finally:
            server.shutdown();server.server_close();thread.join(timeout=5)
            jobs.close();app.extensions['usage_archive'].close();app.extensions['cooling_shortcuts'].close()


if __name__=='__main__':main()
