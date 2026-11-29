"""Power-only cards and a single on-demand settings dialog. No appliance traffic."""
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
        app=create_app({'DEMO':False,'TESTING':True,'ADMIN_PIN':'012345','SECRET_KEY':'test',
                        'SESSION_COOKIE_SECURE':False,'CONFIG_DIR':directory,'DATA_DIR':directory,
                        'START_SCHEDULER':False},service=HomeService(demo=True))
        app.extensions['samsung_local'].demo=True
        server=make_server('127.0.0.1',0,app,threaded=True)
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        errors=[]
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(channel='msedge',headless=True)
                for width in (1440,390):
                    context=browser.new_context(viewport={'width':width,'height':900})
                    page=context.new_page();page.on('pageerror',lambda error:errors.append(str(error)))
                    requests=[]
                    powerRequests=[]
                    page.on('request',lambda r:powerRequests.append(r.url) if r.method=='POST' and (r.url.endswith('/local/connect') or r.url.endswith('/local/refresh')) else None)
                    page.on('request',lambda r:requests.append(r.post_data_json['device_id']) if r.url.endswith('/local/options') else None)
                    page.goto(f'http://127.0.0.1:{server.server_port}')
                    expect(page.locator('#admin-dialog')).to_be_visible()
                    page.locator('#admin-pin').fill('012345');page.locator('#admin-submit').click()
                    expect(page.locator('#admin-dialog')).not_to_be_visible()
                    # Cooling is already read on the initial dashboard after PIN login.
                    expect(page.locator('#devices .device')).to_have_count(5)
                    page.wait_for_function('!window.cooling.isBusy()')
                    light=page.locator('#lights-grid [role=switch]').first
                    previous_light=light.get_attribute('aria-checked')
                    beforeEntry=len(powerRequests)
                    with page.expect_response(lambda response: response.url.endswith('/api/cooling/state')) as entry:
                        page.locator('[data-tab=cooling]').click()
                    assert entry.value.ok
                    assert len(powerRequests)==beforeEntry
                    expect(page.locator('.device')).to_have_count(5)
                    expect(page.locator('#cooling-host #connect')).to_have_count(0)
                    expect(page.locator('#cooling-host #refresh')).to_have_count(0)
                    expect(page.locator('.device h3')).to_have_text(['거실에어컨','주방에어컨','안방에어컨','침실2에어컨','침실3에어컨'])
                    assert not requests
                    with page.expect_response(lambda response: response.url.endswith('/api/local/refresh')) as refreshed:
                        page.locator('#refresh').first.click()
                    assert refreshed.value.ok
                    artifact=Path(__file__).resolve().parents[1]/'artifacts'
                    artifact.mkdir(exist_ok=True)
                    page.screenshot(path=str(artifact/f'cooling-cards-{width}.png'),full_page=True)
                    assert page.locator('#devices .readings').count()==0
                    assert page.locator('#devices select').count()==0
                    first=page.locator('.device').first
                    first.locator('[data-action="power"]').click()
                    expect(first.locator('[role="switch"]')).to_have_attribute('aria-checked','true')
                    assert not requests
                    held=[]
                    def hold(route):
                        if not held:held.append(route)
                        else:route.continue_()
                    page.route('**/api/local/options',hold)
                    first.locator('[data-extra-id]').click()
                    expect(page.locator('#options-dialog')).to_be_visible()
                    expect(page.locator('#refresh')).to_be_disabled()
                    page.locator('#options-device').select_option('demo-1')
                    held[0].continue_()
                    expect(page.locator('#options-title')).to_have_text('침실3에어컨 · 추가 설정')
                    expect(page.locator('#options-body .option-controls')).to_have_count(1)
                    page.screenshot(path=str(artifact/f'cooling-popup-{width}.png'))
                    assert requests==['demo-3','demo-1']
                    page.unroute('**/api/local/options')
                    page.locator('#options-device').select_option('demo-3')
                    expect(page.locator('#options-body .device-controls')).to_have_count(1)
                    popup=page.locator('#options-body')
                    expect(popup.locator('.device-controls select option')).to_have_text(['자동','냉방','제습','송풍'])
                    for mode,label in [('Auto','자동'),('Dry','제습')]:
                        popup.locator('.device-controls select').select_option(mode)
                        popup.locator('[data-action="mode"]').click()
                        expect(popup.locator('.readings')).to_contain_text(label)
                        expect(popup.locator('[data-action="mode"]')).to_be_enabled()
                    popup.locator('.device-controls select').select_option('Cool')
                    popup.locator('[data-action="mode"]').click()
                    expect(popup.locator('[data-action="temperature"]')).to_be_enabled()
                    popup.locator('input').fill('28')
                    popup.locator('[data-action="temperature"]').click()
                    expect(popup.locator('.readings')).to_contain_text('28℃')
                    for field,value in [('fan_speed','2'),('wind_direction','All'),('air_purify','On'),('wind_free','On'),('long_wind','On'),('auto_dry','Off')]:
                        row=popup.locator(f'[data-option="{field}"]')
                        expect(row.locator('select')).to_be_enabled()
                        row.locator('select').select_option(value);row.locator('button').click()
                        expect(row.locator('button')).to_be_enabled()
                    page.locator('#options-close').click()
                    expect(page.locator('#options-dialog')).not_to_be_visible()
                    assert page.locator('#devices .readings').count()==0
                    assert not page.evaluate('document.documentElement.scrollWidth>innerWidth')
                    page.locator('[data-tab=lights]').click()
                    expect(page.locator('#cooling-panel')).not_to_be_visible()
                    expect(light).to_have_attribute('aria-checked',previous_light)
                    light.click()
                    expect(light).to_have_attribute('aria-checked','false' if previous_light=='true' else 'true')
                    beforeEntry=len(powerRequests)
                    with page.expect_response(lambda response: response.url.endswith('/api/cooling/state')) as reentry:
                        page.locator('[data-tab=cooling]').click()
                    assert reentry.value.ok
                    assert len(powerRequests)==beforeEntry
                    expect(page.locator('#refresh')).to_be_enabled()
                    first.locator('[data-extra-id]').click()
                    expect(page.locator('#options-body .option-controls')).to_have_count(1)
                    # Expire the shared session and attempt another popup read.
                    info=page.request.get(f'http://127.0.0.1:{server.server_port}/api/session').json()
                    page.request.post(f'http://127.0.0.1:{server.server_port}/api/logout',data={},headers={'X-CSRF-Token':info['csrf']})
                    page.locator('#options-reload').click()
                    expect(page.locator('#admin-dialog')).to_be_visible()
                    expect(page.locator('#options-dialog')).not_to_be_visible()
                    expect(page.locator('#cooling-host .device')).to_have_count(0)
                    page.locator('#admin-pin').fill('012345');page.locator('#admin-submit').click()
                    expect(page.locator('#admin-dialog')).not_to_be_visible()
                    expect(page.locator('#refresh')).to_be_enabled()
                    page.route('**/api/local/refresh',lambda route:route.fulfill(status=502,json={'error':'Simulated cooling failure'}))
                    page.locator('#refresh').click()
                    expect(page.locator('#cooling-host #error')).to_have_text('Simulated cooling failure')
                    expect(page.locator('#refresh')).to_be_enabled()
                    page.unroute('**/api/local/refresh')
                    page.locator('#refresh').click()
                    expect(page.locator('#cooling-host #error')).to_be_empty()
                    expect(page.locator('#refresh')).to_be_enabled()
                    context.close()
                browser.close()
            assert not errors,errors
            print('Integrated KDOne PIN, cooling controls, menu switching, stale responses and session expiry passed on desktop/mobile')
        finally:
            server.shutdown();server.server_close();thread.join(timeout=5)
            app.extensions['jobs'].close();app.extensions['usage_archive'].close();app.extensions['cooling_shortcuts'].close()


if __name__=='__main__':main()
