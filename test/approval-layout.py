"""Offline geometry test. Run with Python Playwright and local Chrome, without a running hub."""
import json
from pathlib import Path

from playwright.sync_api import sync_playwright


UI = Path(__file__).resolve().parents[1] / "surface"
TARGET = "github:mortal7520/main:" + "0123456789abcdef" * 4
STATUS = {
    "version": "11.1.0",
    "audit_chain": {"ok": True, "count": 12753},
    "approvals": [{
        "id": "apr_000000000000", "action": "external_send", "status": "pending",
        "target_id": TARGET, "summary": "Publish verified repositories to GitHub main",
        "payload_sha256": "b" * 64, "payload": {"target": TARGET},
    }],
    "tasks": [{"title": "Adjacent task", "status": "needs_human", "id": "fixture"}],
}

# A rectangle can be in view and still be covered by a neighboring card.
MEASURE = """button => {
  const box = button.getBoundingClientRect();
  const card = button.closest('.card').getBoundingClientRect();
  const hit = [0.15, 0.5, 0.85].every(f =>
    document.elementFromPoint(box.x + f * box.width, box.y + box.height / 2) === button);
  return {action: button.dataset.decide || button.id, x: Math.round(box.x), y: Math.round(box.y),
    width: Math.round(box.width), cardRight: Math.round(card.right), hit,
    inside: box.left >= card.left && box.right <= Math.min(card.right, innerWidth)
      && box.top >= 0 && box.bottom <= Math.min(card.bottom, innerHeight)};
}"""


def measure(browser, fragment):
    context = browser.new_context(offline=True, service_workers="block")
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    def serve(route):
        url = route.request.url
        if route.request.method == "GET":
            if url == "https://fixture.invalid/":
                return route.fulfill(path=UI / "ui.html")
            if url == "https://fixture.invalid/ui.js":
                return route.fulfill(path=UI / "ui.js", content_type="text/javascript")
            if url == "https://fixture.invalid/api/status":
                return route.fulfill(json=STATUS)
        errors.append(url)
        route.abort()

    context.route("**/*", serve)
    page.add_init_script("window.EventSource = class { addEventListener() {} }")
    page.goto("https://fixture.invalid/" + fragment)
    page.wait_for_selector("#blockedList button", timeout=5000)
    assert page.locator("[data-decide], input[type=password]").count() == 0
    page.locator(".history > summary").click()
    page.locator("#history summary").click()
    assert page.locator("#history code").text_content() == TARGET
    for width in (320, 390, 700, 768, 1024, 1366):
        page.set_viewport_size({"width": width, "height": 844})
        page.evaluate("window.scrollTo(0, 0)")
        buttons = [b.evaluate(MEASURE) for b in page.locator("#blockedList button").all()]
        assert len(buttons) == 2
        yield {"width": width, "fragment": fragment, "buttons": buttons,
               "overflow": page.evaluate("document.documentElement.scrollWidth - innerWidth")}
    context.close()
    assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as driver:
        chrome = driver.chromium.launch(channel="chrome", headless=True)
        fragments = ("", "#approval=apr_000000000000", "#approvals=apr_000000000000,apr_000000000001")
        results = [row for fragment in fragments for row in measure(chrome, fragment)]
        print(json.dumps({"chrome": chrome.version, "results": results}))
        chrome.close()
        assert all(r["overflow"] == 0 and all(b["inside"] and b["hit"] for b in r["buttons"])
                   for r in results), "Task actions overflow or are covered"
