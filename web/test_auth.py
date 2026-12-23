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


def messages(alice, bob, tab):
    def send(page, text):
        page.locator("textarea").fill(text)
        page.get_by_test_id("send").click()
        page.get_by_role("log").get_by_text(text, exact=True).wait_for()

    def history(page, texts):
        page.get_by_role("log").get_by_text(texts[-1], exact=True).wait_for(timeout=35000)
        page.get_by_test_id("queued").first.wait_for(state="hidden", timeout=35000)
        assert page.locator('[data-testid="bubble"] > div').all_inner_texts() == texts

    for page in [alice, tab]:
        page.get_by_test_id("open-chat").click()
        page.locator("textarea").wait_for()
    path = "**/coffeechat.v1.JournalService/SendMessage"
    attempts = []
    texts = ["Кофе с молоком ☕", "Да, давай!", "Сохранится после перезапуска", "Вторая запись в очереди"]
    def lost_ack(route):
        if route.request.method != "POST":
            return route.continue_()
        data = route.request.post_data_buffer
        assert texts[0].encode() not in data
        attempts.append(data)
        if len(attempts) == 1:
            assert route.fetch().ok
            return route.abort()
        route.continue_()

    alice.context.route(path, lost_ack)
    send(alice, texts[0])
    history(tab, texts[:1])
    history(alice, texts[:1])
    assert len(attempts) == 1
    alice.context.unroute(path, lost_ack)
    print("OK lost ACK recovered from journal without replay")

    # Если сервер вообще не получил запрос, повтор должен сохранить ID и шифротекст.
    retries = []

    def lost_request(route):
        if route.request.method != "POST":
            return route.continue_()
        retries.append(route.request.post_data_buffer)
        if len(retries) == 1:
            return route.abort()
        return route.continue_()

    bob.route(path, lost_request)
    send(tab, texts[1])
    history(alice, texts[:2])
    history(tab, texts[:2])
    bob.unroute(path, lost_request)
    assert len(retries) == 2 and retries[0] == retries[1]
    print("OK identical retry after request lost before write")
    bob.set_offline(True)
    tab.locator(".conversation").get_by_text("Нет сети.", exact=False).wait_for(timeout=10000)
    for text in texts[2:]:
        send(tab, text)
    assert tab.get_by_test_id("queued").count() == 2
    tab.close()
    bob.set_offline(False)
    tab = bob.new_page()
    tab.goto(ORIGIN)
    tab.locator("form input").fill(PIN)
    tab.get_by_text("Войти", exact=True).click()
    tab.get_by_test_id("open-chat").click()
    history(tab, texts)
    history(alice, texts)
    alice.reload()
    alice.locator("form input").fill(PIN)
    alice.get_by_text("Войти", exact=True).click()
    alice.get_by_test_id("open-chat").click()
    history(alice, texts)
    print("OK bilateral messages, durable offline queue and ordered history")

    # Pin a stale frame on disk while the other profile crosses the epoch boundary.
    bob.set_offline(True)
    tab.locator(".conversation").get_by_text("Нет сети.", exact=False).wait_for(timeout=10000)
    send(tab, "offline at rotation")
    tab.get_by_test_id("queued").wait_for()
    tab.close()
    writes = []
    alice.context.on("response", lambda r: writes.append(r.status)
                     if r.url.endswith("/SendMessage") and r.request.method == "POST" else None)
    for n in range(28):
        texts.append(f"rotation {n}")
        send(alice, texts[-1])
    history(alice, texts)
    assert len(writes) == 29 and all(code == 200 for code in writes), writes
    bob.set_offline(False)
    responses = []
    bob.on("response", lambda r: responses.append(r.status)
           if r.url.endswith("/SendMessage") and r.request.method == "POST" else None)
    tab = bob.new_page()
    tab.goto(ORIGIN)
    tab.locator("form input").fill(PIN)
    tab.get_by_text("Войти", exact=True).click()
    tab.get_by_test_id("open-chat").click()
    texts.append("offline at rotation")
    history(tab, texts)
    history(alice, texts)
    assert responses == [409, 200], responses
    texts.append("reply after rotation")
    send(alice, texts[-1])
    history(tab, texts)
    print("OK private commit, offline epoch conflict and bilateral delivery")


def new_contact(browser, admin, folder, env):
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
    assert tab.locator("form code").inner_text() == sp.check_output(
        [admin, "fingerprint", request], env=env, text=True).strip()
    signature = sp.check_output([admin, "sign-device", request, folder/"seed"], env=env)
    assert bob.request.post(API + "/coffeechat.v1.AuthService/ApproveEnrollment",
                            headers={"Origin": ORIGIN, "Connect-Protocol-Version": "1"},
                            data=json.loads(signature)).ok
    tab.get_by_test_id("ready").wait_for(state="attached")
    recipient = tab.get_by_test_id("device").inner_text()
    tab.close()
    assert not bob.pages
    return bob, recipient


def direct_chat(browser, alice, admin, folder, env):
    alice.get_by_test_id("ready").wait_for(state="attached")
    bob, recipient = new_contact(browser, admin, folder, env)
    alice.bring_to_front()
    alice.get_by_role("button", name="Новый чат", exact=True).first.click()
    alice.get_by_label("ID устройства собеседника").fill(recipient)
    alice.get_by_text("Создать чат", exact=True).click()
    def read_group(page):
        page.get_by_test_id("open-chat").click()
        page.locator(".membership summary").click()
        group = page.get_by_test_id("group").inner_text()
        page.locator(".back").click()
        return group

    group = read_group(alice)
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
        assert tab.get_by_test_id("open-chat").count() == 1
        assert read_group(tab) == group
        assert tab.get_by_role("alert").count() == int(attempt == 0)
        if not attempt:
            bob.unroute(path, interrupt)
        if attempt < 2:
            tab.reload()
    print("OK offline Welcome, lost ACK, replay and encrypted restore")
    messages(alice, bob, tab)
    bob.close()
    alice.bring_to_front()
    alice.locator(".back").click()
    for i in (1, 2):
        context, peer = new_contact(browser, admin, folder, env)
        context.close()
        alice.bring_to_front()
        alice.locator(".add").click()
        alice.get_by_label("ID устройства собеседника").fill(peer)
        alice.get_by_text("Создать чат", exact=True).click()
        alice.get_by_test_id("open-chat").nth(i).wait_for()

    calls = []
    def observe(req):
        if req.method == "POST" and "/coffeechat.v1.JournalService/" in req.url:
            calls.append(req.url.rsplit("/", 1)[1])

    alice.context.on("request", observe)
    with alice.context.expect_event("response", lambda r: r.url.endswith("/CheckJournals")
                               and r.request.method == "POST") as check:
        alice.get_by_label("Обновить", exact=True).click()
    assert check.value.ok
    alice.get_by_test_id("open-chat").first.click()
    alice.locator("textarea").fill("Три чата")
    alice.get_by_test_id("send").click()
    alice.get_by_role("log").get_by_text("Три чата", exact=True).wait_for()
    alice.get_by_test_id("queued").first.wait_for(state="hidden")
    assert calls.count("SendMessage") == 1 and calls.count("ReadJournal") == 2, calls
    print("OK three chats, batched check, only the outgoing journal read")


def exercise(browser, admin, folder, env):
    context = browser.new_context(permissions=["clipboard-read", "clipboard-write"])
    framed = context.new_page()
    framed.set_content(f'<iframe src="{ORIGIN}"></iframe>')
    frame = framed.frame_locator("iframe")
    frame.get_by_text("Откройте CoffeeChat в отдельной вкладке.").wait_for()
    assert not frame.locator("form").count() and not framed.workers
    framed.close()
    print("OK framed app blocked before login")
    page = context.new_page()
    page.set_default_timeout(15000)
    page.on("pageerror", lambda e: print("Page error:", e.name))
    page.goto(ORIGIN)
    assert "default-src 'none'" in page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute("content")
    assert page.locator('meta[name="referrer"]').get_attribute("content") == "no-referrer"
    form = page.locator("form")
    button = page.get_by_role("button", name="Продолжить")
    form.locator("textarea").wait_for()
    assert page.workers and page.workers[0].url.startswith("blob:")
    # Числовой адрес отличается от разрешённого localhost. Нужен именно отказ CSP.
    assert page.workers[0].evaluate("""async () => {
        const blocked = new Promise(resolve => {
            self.addEventListener('securitypolicyviolation', e => resolve(e.effectiveDirective),
                                  {once: true});
            setTimeout(() => resolve('timeout'), 3000);
        });
        await fetch('http://127.0.0.1:5173/csp-check').catch(() => {});
        return blocked;
    }""") == "connect-src"
    print("OK crypto worker inherits connect-src")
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
    page.get_by_role("navigation", name="Чаты").wait_for()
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
    page.get_by_role("navigation", name="Чаты").wait_for()
    print("OK lock, PIN login without invitation")
    direct_chat(browser, page, admin, folder, env)
    other = context.new_page()
    other.goto(ORIGIN)
    other.locator("form input").fill(PIN)
    other.get_by_text("Войти", exact=True).click()
    other.get_by_role("navigation", name="Чаты").wait_for()
    page.locator(".conversation .gear").click()
    page.locator(".drawer .lockChat").click()
    page.get_by_text("С возвращением").wait_for()
    other.get_by_text("С возвращением").wait_for(timeout=6000)
    other.close()
    print("OK manual lock across two tabs")
    page.get_by_text("EN", exact=True).click()
    page.get_by_text("Welcome back").wait_for()
    page.get_by_text("RU", exact=True).click()
    page.get_by_text("Диагностика").click()
    page.get_by_text("Состояние системы").wait_for()
    page.wait_for_function("async () => !!(await navigator.serviceWorker.getRegistration())?.active")
    print("OK diagnostic service worker registered")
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
