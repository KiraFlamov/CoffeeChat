"""Локальная проверка входа. Запуск из корня после task db:up и task migrate."""
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
from time import sleep
from urllib.request import urlopen

from playwright.sync_api import sync_playwright

ORIGIN = "http://localhost:5173"
API = "http://localhost:8080"
PIN = "279145"


def direct_chat(browser, alice, admin, folder, env):
    alice.get_by_test_id("ready").wait_for()
    bob = browser.new_context(permissions=["clipboard-read", "clipboard-write"])
    tab = bob.new_page()
    tab.goto(ORIGIN)
    tab.locator("textarea").fill(sp.check_output([admin, "invite"], env=env, text=True))
    tab.get_by_text("Продолжить").click()
    inputs = tab.locator("form input")
    inputs.first.fill(PIN)
    inputs.last.fill(PIN)
    tab.get_by_text("Отправить заявку").click()
    tab.get_by_text("Скопировать заявку").click()
    tab.get_by_text("Заявка скопирована").wait_for()
    request = folder / "bob.json"
    request.write_text(tab.evaluate("navigator.clipboard.readText()"))
    signature = sp.check_output([admin, "sign-device", request, folder/"seed"], env=env)
    assert bob.request.post(API + "/coffeechat.v1.AuthService/ApproveEnrollment",
                            headers={"Origin": ORIGIN, "Connect-Protocol-Version": "1"},
                            data=json.loads(signature)).ok
    tab.get_by_test_id("ready").wait_for()
    recipient = tab.get_by_test_id("device").inner_text()
    tab.close()
    assert not bob.pages
    alice.bring_to_front()
    alice.get_by_label("ID устройства собеседника").fill(recipient)
    alice.get_by_text("Создать чат", exact=True).click()
    group = alice.get_by_test_id("group").inner_text()
    print("OK chat created with recipient offline")
    path = "**/coffeechat.v1.DirectoryService/AckWelcome"
    acks = []
    bob.on("request", lambda r: acks.append(True) if r.url.endswith("/AckWelcome")
           and r.method == "POST" else None)

    def interrupt(route):
        if route.request.method == "POST":
            return route.abort()
        route.continue_()
    bob.route(path, interrupt)
    tab = bob.new_page()
    tab.goto(ORIGIN)
    for attempt in range(3):
        tab.locator("form input").fill(PIN)
        tab.get_by_text("Войти", exact=True).click()
        tab.get_by_test_id("ready").wait_for(state="attached")
        assert len(acks) == [1, 2, 2][attempt]
        assert tab.get_by_test_id("group").all_inner_texts() == [group]
        assert tab.get_by_role("alert").count() == int(attempt == 0)
        if not attempt:
            bob.unroute(path, interrupt)
        tab.reload()
    print("OK offline Welcome, lost ACK, replay and encrypted restore")
    bob.close()
    alice.bring_to_front()


def exercise(browser, admin, folder, env):
    context = browser.new_context(permissions=["clipboard-read", "clipboard-write"])
    page = context.new_page()
    page.set_default_timeout(15000)
    page.on("pageerror", lambda e: print("Page error:", e.name))
    page.goto(ORIGIN)
    form = page.locator("form")
    button = page.get_by_role("button", name="Продолжить")
    form.locator("textarea").wait_for()
    if os.getenv("AUTH_PREVIEW"):
        page.screenshot(path="server/bin/entry.png")
        page.set_viewport_size({"width": 375, "height": 780})
        page.screenshot(path="server/bin/mobile.png")
    assert page.evaluate("document.body.scrollWidth <= innerWidth")
    invite = sp.check_output([admin, "invite"], env=env, text=True)
    bad = json.loads(invite)
    bad["admin_fingerprint"] = "0"*64
    form.locator("textarea").fill(json.dumps(bad))
    button.click()
    page.get_by_role("alert").wait_for()
    form.locator("textarea").fill(invite)
    button.click()
    fields = form.locator("input")
    fields.first.fill(PIN)
    fields.last.fill("111111")
    page.get_by_text("Отправить заявку").click()
    page.get_by_text("PIN не совпадают.").wait_for()
    fields.last.fill(PIN)
    page.get_by_text("Отправить заявку").click()
    page.get_by_text("Скопировать заявку").click()
    page.get_by_text("Заявка скопирована").wait_for()
    binding = page.evaluate("navigator.clipboard.readText()")
    request = folder / "binding.json"
    request.write_text(binding)
    fingerprint = sp.check_output([admin, "fingerprint", request], env=env, text=True).strip()
    assert form.locator("code").inner_text() == fingerprint
    print("OK invite fingerprint, PIN confirmation, enrollment")
    # Имитируем ответ после удаления неподтверждённой заявки по TTL.
    path = "**/coffeechat.v1.AuthService/GetEnrollmentStatus"
    def missing(route):
        if route.request.method != "POST":
            return route.continue_()
        route.fulfill(status=401, headers={"Access-Control-Allow-Origin": ORIGIN},
                      content_type="application/json", body='{"code":"unauthenticated"}')
    context.route(path, missing)
    page.get_by_text("Проверить сейчас").click()
    page.get_by_text("Заявка истекла").wait_for()
    context.unroute(path, missing)
    print("OK missing enrollment, no automatic key deletion")
    page.reload()
    page.get_by_text("С возвращением").wait_for()
    for _ in range(5):
        fields.first.fill("000000")
        page.get_by_text("Войти", exact=True).click()
        page.get_by_role("alert").wait_for()
    page.get_by_text("Повторите через", exact=False).wait_for()
    page.reload()
    page.get_by_text("Повторите через", exact=False).wait_for()
    fields.first.fill(PIN)
    page.get_by_text("Войти", exact=True).click()
    page.get_by_text("Ждём одобрения").wait_for()
    print("OK persistent PIN delay, restored enrollment")
    approval = sp.check_output([admin, "sign-device", request, folder/"seed"], env=env)
    response = context.request.post(
        API + "/coffeechat.v1.AuthService/ApproveEnrollment",
        headers={"Origin": ORIGIN, "Connect-Protocol-Version": "1"},
        data=json.loads(approval))
    assert response.ok, response.status
    page.get_by_text("Вы на связи").wait_for()
    print("OK approval, session, authenticated WebSocket")
    assert page.evaluate("""async () => {
        const [info] = await indexedDB.databases();
        return new Promise((resolve, reject) => {
            const db = indexedDB.open(info.name);
            db.onerror = reject;
            db.onsuccess = () => {
                const row = db.result.transaction('vault').objectStore('vault').get('device');
                row.onsuccess = () => {
                    const r = row.result;
                    resolve(Object.keys(r).sort().join() === 'ciphertext,failures,iv,retryAt,salt'
                        && r.ciphertext.byteLength > 256 && r.iv.length === 12 && r.salt.length === 16);
                    db.result.close();
                };
            };
        });
    }""")
    # Заморозку таймера вкладки имитируем сдвигом часов перед возвращением.
    page.evaluate("""() => {
        Object.defineProperty(document,'hidden',{value:true,configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
        const now = Date.now();
        Date.now = () => now + 901000;
        Object.defineProperty(document,'hidden',{value:false,configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    page.get_by_text("С возвращением").wait_for()
    fields.first.fill(PIN)
    page.get_by_text("Войти", exact=True).click()
    page.get_by_text("Вы на связи").wait_for()
    print("OK lock, PIN login without invitation")
    direct_chat(browser, page, admin, folder, env)
    other = context.new_page()
    other.goto(ORIGIN)
    other.locator("form input").fill(PIN)
    other.get_by_text("Войти", exact=True).click()
    other.get_by_text("Вы на связи").wait_for()
    page.get_by_text("Заблокировать").click()
    page.get_by_text("С возвращением").wait_for()
    other.get_by_text("С возвращением").wait_for(timeout=6000)
    other.close()
    print("OK manual lock across two tabs")
    page.get_by_text("EN", exact=True).click()
    page.get_by_text("Welcome back").wait_for()
    page.get_by_text("RU", exact=True).click()
    page.get_by_text("Диагностика").click()
    page.get_by_text("Состояние системы").wait_for()
    context.close()


def run():
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        key = json.loads(sp.check_output(["node", "-e",
            "console.log(JSON.stringify(require('node:crypto').generateKeyPairSync('ed25519').privateKey.export({format:'jwk'})))"]))
        (folder/"seed").write_text(key["d"])
        env = dict(os.environ, COFFEECHAT_ADMIN_PUBLIC_KEY=key["x"],
                   VITE_ADMIN_PUBLIC_KEY=key["x"], VITE_API_URL=API,
                   VITE_WS_URL="ws://localhost:8080/ws", ADDR="localhost:8080",
                   CORS_ORIGIN=ORIGIN, YDB_DSN="grpc://localhost:2136/local")
        env.pop("YDB_ACCESS_TOKEN", None)
        admin = folder/"admin.exe"
        server = folder/"server.exe"
        for cmd, binary in (("admin",admin),("server",server)):
            sp.run(["go","-C","server","build","-o",binary,"./cmd/"+cmd], check=True)
        vite = ["node", "node_modules/vite/bin/vite.js"]
        out = str(folder / "dist")
        sp.run(vite+["build","--mode","development","--outDir",out], cwd="web", env=env, check=True)
        api = sp.Popen([server], env=env)
        try:
            web = sp.Popen(vite+["preview","--outDir",out,"--port","5173","--strictPort"],cwd="web",env=env)
            try:
                for _ in range(100):
                    if api.poll() is not None or web.poll() is not None:
                        raise RuntimeError("Проверьте порты 8080 и 5173")
                    try:
                        urlopen(ORIGIN, timeout=1).close()
                        break
                    except OSError:
                        sleep(.1)
                with sync_playwright() as pw:
                    browser = pw.chromium.launch()
                    exercise(browser, admin, folder, env)
                    browser.close()
            finally:
                web.terminate()
                web.wait()
        finally:
            api.terminate()
            api.wait()


if __name__ == "__main__":
    run()
