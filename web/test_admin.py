"""Run via COFFEECHAT_BROWSER_TEST=1 go -C server test ./cmd/server -run TestMobileAdmin -v."""
import os
import subprocess as sp
import shutil
import threading
import tempfile
import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

origin = "http://localhost:5179"
api = os.environ["TEST_API"]
seed = os.environ.pop("TEST_SEED")
cli = os.environ["TEST_ADMIN"]
public = os.environ['TEST_PUBLIC']
assert api.startswith("http://127.0.0.1:")


class Site(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/admin':
            self.path = '/index.html'
        super().do_GET()

    def log_message(self, *args):
        pass


def check(page):
    assert page.evaluate('document.body.scrollWidth <= innerWidth')


def run(browser):
    context = browser.new_context(viewport={'width': 375, 'height': 820}, is_mobile=True)
    page = context.new_page()
    page.set_default_timeout(12000)
    cdp = context.new_cdp_session(page)
    cdp.send('WebAuthn.enable')
    cdp.send('WebAuthn.addVirtualAuthenticator', {'options': {
        'protocol': 'ctap2', 'transport': 'internal', 'hasResidentKey': True,
        'hasUserVerification': True, 'isUserVerified': True, 'automaticPresenceSimulation': True}})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    posts = []
    page.on('request',lambda r: posts.append(r.post_data_json) if r.url.endswith('/admin-api') and r.method=='POST' else None)
    def post(data, site=origin):
        return context.request.post(api+'/admin-api',data=data,headers={'Origin':site})
    def click(label):
        page.get_by_text(label,exact=True).click()
    def approve(key, action):
        env=dict(os.environ,COFFEECHAT_WEB_ORIGIN=origin,COFFEECHAT_ADMIN_PUBLIC_KEY=public)
        data = sp.check_output([cli,action,key],input=seed,text=True,env=env)
        return post(json.loads(data))
    page.goto(origin+'/admin')
    page.get_by_text('Войти с Passkey').wait_for()
    if os.getenv('ADMIN_SCREENSHOTS'):
        page.screenshot(path='spike/admin-login.png')
    click('Подключить новый Passkey')
    click('Создать ключ доступа')
    key=page.locator('textarea').input_value()
    check(page)
    assert post({'Action':'list','Token':''}).status==403
    assert post({'Action':'challenge'},'https://example.com').status==403
    assert approve(key,'grant').ok
    click('Войти с Passkey')
    page.locator('h1').get_by_text('Обзор').wait_for()
    check(page)
    if os.getenv('ADMIN_SCREENSHOTS'):
        page.screenshot(path='spike/admin-mobile.png',full_page=True)
        page.set_viewport_size({'width':1280,'height':860})
        check(page)
        page.screenshot(path='spike/admin-wide.png')
        page.set_viewport_size({'width':375,'height':820})
    login=next(p for p in posts if p['Action']=='login')
    assert post(login).status==403
    assert post(dict(login,Signature='AAAA')).status==403
    assert post(dict(login,Nonce=login['Nonce']+'A')).status==403
    assert post(dict(login,Action='invite',Target='24')).status==403
    def enroll(touch=False):
        page.get_by_role('navigation').get_by_text('Приглашения').click()
        click('Создать приглашение')
        invite=page.locator('textarea').input_value()
        check(page)
        user=browser.new_page(has_touch=touch, viewport={'width':390 if touch else 1280,'height':820})
        user.set_default_timeout(16000)
        user.on('pageerror', lambda e: errors.append(str(e)))
        user.goto(origin)
        user.locator('form textarea').fill(invite)
        user.get_by_role('button',name='Продолжить').click()
        for box in (user.locator('form input').first,user.locator('form input').last):
            box.fill('269458')
        user.get_by_text('Отправить заявку').click()
        fp=user.locator('form code').inner_text()
        page.bring_to_front()
        click('Обновить')
        page.get_by_role('navigation').get_by_text('Заявки').click()
        page.get_by_text(fp,exact=True).wait_for()
        check(page)
        click('Одобрить')
        assert page.get_by_text('Подтвердить Passkey').is_disabled()
        page.locator('dialog input').fill(fp[-8:])
        click('Подтвердить Passkey')
        page.get_by_text('Нет заявок на рассмотрении').wait_for()
        user.bring_to_front()
        if user.get_by_text('Проверить сейчас').is_visible(): user.get_by_text('Проверить сейчас').click()
        user.get_by_role('navigation',name='Чаты').wait_for()
        user.get_by_test_id('ready').wait_for(state='attached')
        user.reload()
        pin=user.get_by_label('PIN', exact=True)
        pin.wait_for()
        assert not user.get_by_role('button', name='Войти', exact=True).count()
        if touch:
            for digit in '269458':
                user.locator('.pinPad').get_by_role('button', name=digit, exact=True).click()
        else:
            assert not user.locator('.pinPad').count()
            pin.press_sequentially('26945')
            assert pin.input_value()=='26945'
            user.keyboard.press('8')
        user.get_by_test_id('ready').wait_for(state='attached')
        print('Automatic PIN unlock OK', 'touch' if touch else 'keyboard')
        return user
    user=enroll()
    page.bring_to_front()
    peer=enroll(touch=True)
    peer_id=peer.get_by_test_id('device').inner_text()
    user.bring_to_front()
    user.locator('.add').click()
    user.get_by_label('ID устройства собеседника').fill(peer_id)
    user.get_by_text('Создать чат', exact=True).click()
    user.get_by_test_id('open-chat').click()
    user.locator('textarea').fill('Проверка делегирования')
    user.get_by_test_id('send').click()
    peer.bring_to_front()
    peer.get_by_label('Обновить',exact=True).click()
    peer.get_by_test_id('open-chat').click()
    peer.get_by_role('log').get_by_text('Проверка делегирования').wait_for()
    print('MLS between two delegated devices OK')
    peer.locator('.back').click()
    for client in [peer, user]:
        client.bring_to_front()
        toggle=client.locator('.toggleNav')
        if toggle.is_visible() and toggle.get_attribute('aria-expanded')=='false':
            toggle.click()
        client.get_by_text('Включить группы',exact=False).click()
        client.get_by_text('Обновить это устройство').click()
        client.get_by_test_id('groups-enabled').wait_for(state='attached')
    user.locator('.profileBar button[aria-label="Профиль"]').click()
    user.get_by_role('button',name='Кот Мокко').click()
    user.get_by_role('button',name='Сохранить профиль').click()
    user.get_by_text('Профиль сохранён').wait_for()
    user.locator('.drawerHeading [aria-label="Закрыть"]').click()
    user.locator('.add').click()
    user.locator('.groupBuilder summary').click()
    user.locator('.groupBuilder input[type=checkbox]').check()
    title='Встреча за кофе'
    user.get_by_label('Название группы (необязательно)').fill(title)
    user.get_by_text('Проверить состав', exact=True).click()
    user.locator('.groupReview').get_by_text(peer_id, exact=True).wait_for()
    user.get_by_role('button', name='Создать группу', exact=True).click()
    user.locator('.chatHeading').get_by_text(title, exact=True).wait_for()
    peer.bring_to_front()
    peer.get_by_label('Обновить',exact=True).click()
    peer.get_by_test_id('open-group').filter(has_text=title).click()
    peer.locator('.chatHeading').get_by_text(title, exact=True).wait_for()
    print('Reviewed group name received on second device OK')
    user.bring_to_front()
    user.get_by_label('Сообщение',exact=True).fill('Будешь кофе?')
    user.get_by_test_id('send').click()
    peer.bring_to_front()
    message=peer.get_by_test_id('bubble').filter(has_text='Будешь кофе?')
    message.locator('[data-face="1"]').wait_for()
    message.get_by_label('Действия').click()
    message.get_by_role('button',name='👍').click()
    user.bring_to_front()
    user.locator('.reaction').filter(has_text='👍').wait_for()
    assert user.get_by_role('log').get_by_text('Будешь кофе?',exact=True).count()==1
    print('Avatar, message and reaction across two devices OK')
    user.get_by_test_id('open-chat').click()
    user.get_by_role('log').get_by_text('Проверка делегирования').wait_for()
    user.get_by_label('Сообщение',exact=True).fill('Личное сообщение')
    user.get_by_test_id('send').click()
    peer.bring_to_front()
    peer.locator('.back').click()
    peer.get_by_test_id('open-chat').click()
    peer.get_by_role('log').get_by_text('Личное сообщение',exact=True).wait_for()
    peer.locator('.chatHeading [data-face="1"]').wait_for()
    user.bring_to_front()
    user.get_by_test_id('bubble').filter(has_text='Личное сообщение').wait_for()
    assert user.get_by_role('log').get_by_text('Личное сообщение',exact=True).count()==1
    print('Avatar and single message in direct chat OK')
    print('Passkey grant, login, replay refusal, invite, delegated approval and verified chat session OK')
    page.bring_to_front()
    click('Обновить')
    for tab in ['Устройства','Безопасность','Система','Пользователи']:
        page.get_by_role('navigation').get_by_text(tab).click()
        check(page)
    page.locator('article').filter(has_text=peer_id).get_by_text('Заблокировать',exact=True).click()
    click('Подтвердить Passkey')
    page.get_by_text('Разблокировать',exact=True).wait_for()
    page.get_by_role('navigation').get_by_text('Устройства').click()
    page.locator('article').filter(has_text=peer_id).get_by_text('Доступ заблокирован · Сеансов 0', exact=True).wait_for()
    assert not page.locator('article').filter(has=page.get_by_text('Завершить сеанс',exact=True)).filter(has_text=peer_id[:8]).count()
    click('Разблокировать')
    click('Подтвердить Passkey')
    page.locator('article').filter(has_text=peer_id).get_by_text('Доступ разрешён',exact=False).wait_for()
    assert approve(key,'retire').ok
    assert approve(key,'grant').status==403
    token=next(p for p in posts if p['Action']=='list')
    assert post(token).status==403
    click('Обновить')
    page.get_by_text('Войти с Passkey').wait_for()
    assert not errors,errors
    print('Block, forced logout, restore, retirement, mobile width OK')


with tempfile.TemporaryDirectory() as dist, sync_playwright() as pw:
    env=dict(os.environ,VITE_API_URL=api,VITE_WS_URL=api.replace('http:', 'ws:')+'/ws',VITE_ADMIN_PUBLIC_KEY=public)
    sp.run([shutil.which('pnpm'),'--filter','@coffeechat/web','run','build','--mode','test','--outDir',dist],env=env,check=True)
    with ThreadingHTTPServer(('127.0.0.1',5179),lambda *args:Site(*args,directory=dist)) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        browser=pw.chromium.launch()
        try:
            run(browser)
        finally:
            browser.close()
            server.shutdown()
