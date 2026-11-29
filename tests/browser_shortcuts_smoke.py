"""Cooling shortcut editor and worker, using temporary config and simulated devices."""
import sys
import tempfile
import threading
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from playwright.sync_api import sync_playwright,expect
from werkzeug.serving import make_server
from webapp import create_app
from home_service import HomeService


def main():
    with tempfile.TemporaryDirectory() as directory:
        app=create_app({'TESTING':True,'DEMO':False,'ADMIN_PIN':'012345','SECRET_KEY':'test',
            'CONFIG_DIR':directory,'DATA_DIR':directory,'START_SCHEDULER':False},service=HomeService(demo=True))
        app.extensions['samsung_local'].demo=True
        manager=app.extensions['cooling_shortcuts'];manager.start()
        server=make_server('127.0.0.1',0,app,threaded=True)
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        errors=[]
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(channel='msedge',headless=True)
                for width in (1440,390):
                    context=browser.new_context(viewport={'width':width,'height':950})
                    page=context.new_page();page.on('pageerror',lambda error:errors.append(str(error)))
                    page.goto(f'http://127.0.0.1:{server.server_port}')
                    page.locator('#admin-pin').fill('012345');page.locator('#admin-submit').click()
                    expect(page.locator('#admin-dialog')).not_to_be_visible()
                    expect(page.locator('#cooling-host .device')).to_have_count(5)
                    expect(page.locator('#overview-panel')).to_be_visible()
                    page.wait_for_function('!window.cooling.isBusy()')
                    page.locator('[data-tab=cooling]').click()
                    expect(page.locator('#shortcut-add')).to_be_enabled()
                    assert page.get_by_text('에어컨 로컬 연결',exact=True).count()==0
                    page.locator('#shortcut-add').click()
                    page.locator('#shortcut-name').fill('주방 냉방')
                    def action_row(index,field,value):
                        row=page.locator('.shortcut-step').nth(index)
                        row.locator('select').nth(0).select_option('demo-4')
                        row.locator('select').nth(1).select_option(field)
                        if field=='temperature':row.locator('input').fill(value)
                        else:row.locator('select').nth(2).select_option(value)
                    action_row(0,'power','true')
                    page.locator('#shortcut-add-action').click();action_row(1,'mode','Cool')
                    page.locator('#shortcut-add-action').click();action_row(2,'temperature','26')
                    page.locator('#shortcut-save').click()
                    expect(page.locator('#shortcut-dialog')).not_to_be_visible()
                    expect(page.locator('.shortcut-run')).to_have_text('주방 냉방')
                    expect(page.locator('#shortcuts')).not_to_contain_text('26')
                    page.get_by_role('button',name='주방 냉방 수정',exact=True).click()
                    page.locator('#shortcut-name').fill('주방 시원하게')
                    expect(page.locator('.shortcut-step')).to_have_count(3)
                    page.locator('#shortcut-add-wait').click()
                    expect(page.locator('.shortcut-step')).to_have_count(4)
                    page.locator('.shortcut-step').last.get_by_role('button',name='행 삭제').click()
                    page.locator('#shortcut-save').click()
                    page.locator('.shortcut-run').click()
                    expect(page.locator('#shortcut-status')).to_contain_text('완료',timeout=15000)
                    kitchen=next(d for d in app.extensions['samsung_local'].state()['devices'] if d['id']=='demo-4')
                    assert kitchen['power'] and kitchen['mode']=='Cool' and kitchen['target_temperature']==26
                    page.screenshot(path=str(Path('artifacts')/f'cooling-shortcuts-{width}.png'),full_page=True)
                    page.on('dialog',lambda dialog:dialog.accept())
                    page.get_by_role('button',name='주방 시원하게 삭제',exact=True).click()
                    expect(page.locator('.shortcut-run')).to_have_count(0)
                    assert not page.evaluate('document.documentElement.scrollWidth>innerWidth')
                    context.close()
                browser.close()
            assert not errors,errors
            print('PASS: login cooling preload, compact shortcut create/edit/run/delete, desktop/mobile')
        finally:
            manager.close();server.shutdown();server.server_close();thread.join(timeout=5)
            app.extensions['jobs'].close();app.extensions['usage_archive'].close()


if __name__=='__main__':main()
