"""Run with python -B test/approval-flow.py. Offline synthetic requests only."""
import hashlib
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

UI = Path(__file__).resolve().parents[1] / "surface"
ROOT = "https://offline.invalid/"
ALLOW = '[data-decide="approve"]'
DENY = '[data-decide="reject"]'


def batch(source_name=None, branch_name=None):
    targets = []
    for i, repo in enumerate(["docs-lab", "index-lab", "team-lab"]):
        targets.append({
            "repo": repo, "source": f"D:/workspace/{repo}",
            "url": f"https://github.com/demo-owner/{repo}.git",
            "ref": "refs/heads/main", "from": str(i + 1) * 40, "to": str(i + 4) * 40,
            "tree": "7" * 40, "permission": "push", "mode": "fast-forward only",
        })
    if source_name:
        targets = [{**targets[0], "repo": "collab-hub",
                    "url": "https://github.com/demo-owner/collab-hub.git",
                    "source": "/".join(["C:", "Users", "Demo", ".codex", "worktrees", source_name, "collab-hub"]),
                    "localRef": "refs/heads/codex/" + branch_name}]
    payload = {"installed": "v35-8-demo-deadbeef0", "adapter": "8" * 64, "targets": targets}

    def digest(obj):
        return hashlib.sha256(json.dumps(obj, separators=(",", ":")).encode()).hexdigest()

    target = "github:demo-owner/main:" + digest(payload)
    bound = {"action": "external_send", "target_id": target,
             "payload": json.loads(json.dumps(payload, sort_keys=True))}
    changes = ", ".join(f"{t['repo']} {t['from'][:9]} -> {t['to'][:9]}" for t in targets)
    return {
        "id": "apr_123456789abc", "status": "pending", "action": "external_send",
        "target_id": target,
        "payload_sha256": digest(bound), "expires_at": "2099-11-30T08:15:45.000Z",
        "summary": "GitHub demo-owner main only. Fast-forward once. " + changes,
        "payload": payload,
    }


MOCK = """
window.EventSource = class {
  addEventListener(name, callback) { if(name==='approval') window.eventRefresh = callback; }
};
window.posts = [];
window.fetch = async (url, options) => {
  const response = (data, status=200) => ({ok:status===200,status,json:async()=>structuredClone(data)});
  if (url==='/api/status') {
    if (window.disconnected) throw Error();
    if (window.delay) {
      const old=structuredClone(fixture);
      window.delay=false;
      await new Promise(done=>window.releaseStale=done);
      return response(old);
    }
    return response(fixture);
  }
  const body=JSON.parse(options.body);
  posts.push({url,body,method:options.method,credentials:options.credentials,headers:options.headers});
  if(window.waiting) await new Promise(done=>window.finish=done);
  if(window.failure) return response({ok:false,code:failure,error:'fixture'},403);
  if(url==='/api/pair'){
    fixture.paired=true;
    return response({ok:true,paired:true});
  }
  if(url!=='/api/approvals') throw Error('Unexpected URL');
  if(window.lost) throw Error();
  const row=fixture.approvals.find(r=>r.id===body.approval_id);
  if(window.mismatch) return response({ok:true,approval:{...row,status:'approved',payload_sha256:'wrong'}});
  row.status = body.decision==='approve'?'approved':'rejected';
  return response({ok:true,approval:row});
};
"""


def check(browser):
    ctx = browser.new_context(offline=True, service_workers="block")
    page = ctx.new_page()
    page.set_default_timeout(3000)
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)

    def serve(route):
        url = route.request.url
        if route.request.method == "GET":
            if url == ROOT:
                return route.fulfill(path=UI / "ui.html")
            if url == ROOT + "ui.js":
                return route.fulfill(path=UI / "ui.js", content_type="text/javascript")
        errors.append(url)
        route.abort()

    ctx.route("**/*", serve)
    page.clock.install()
    page.add_init_script("window.fixture=" + json.dumps({
        "version": "fixture", "paired": False, "approvals": [batch()], "tasks": [],
        "audit_chain": {"ok": True, "count": 3},
    }) + ";" + MOCK)
    el, run = page.locator, page.evaluate

    def reset():
        page.goto(ROOT)
        expect(el("#pairBadge")).to_have_text("未配对")
        expect(el("[data-decide]")).to_have_count(0)
        assert not run("posts.length")

    def pair():
        reset()
        el("#btnPairHello").click()
        expect(el(ALLOW)).to_be_enabled()
        assert run("posts.map(x=>x.body)") == [{"mode": "winhello"}]

    def assert_decision(kind):
        assert run("posts.length") == 2
        post = run("posts[1]")
        assert post["url"] == "/api/approvals" and post["method"] == "POST"
        assert post["credentials"] == "same-origin" and post["headers"]["X-CollabHub-CSRF"] == "1"
        assert post["body"] == {"approval_id": batch()["id"], "decision": kind}

    pair()
    expect(el(".repo")).to_have_count(3)
    for width in (320, 390, 700, 768, 1024, 1280, 1366):
        page.set_viewport_size({"width": width, "height": 720 if width >= 1024 else 844})
        assert run("document.documentElement.scrollWidth === innerWidth")
        for selector in (ALLOW, DENY):
            box = el(selector).bounding_box()
            assert box["height"] >= 44 and (width == 320 or box["y"] + box["height"] <= page.viewport_size["height"])
    el("#evidence summary").press("Enter")
    run("eventRefresh()")
    expect(el("#evidence")).to_have_attribute("open", "")
    el("#evidence summary").press("Enter")
    run("window.waiting=true;window.delay=true;void eventRefresh()")
    run("document.querySelector('[data-decide]').click();document.querySelector('[data-decide]').click();eventRefresh()")
    expect(el("#notice")).to_contain_text("等待")
    expect(el(DENY)).to_be_disabled()
    run("window.finish()")
    expect(el("h1")).to_contain_text("已同意")
    run("window.releaseStale()")
    assert_decision("approve")
    expect(el("[data-decide]")).to_have_count(0)
    el(".history summary").click()
    expect(el("#history")).to_contain_text(batch()["id"])
    run("fixture.approvals[0].status='consumed';eventRefresh()")
    expect(el("h1")).to_contain_text("已使用")
    run("fixture.approvals.unshift({...fixture.approvals[0],status:'pending',id:'apr_222222222222'});eventRefresh()")
    page.clock.fast_forward(21000)
    expect(el(ALLOW)).to_have_attribute("data-id", "apr_222222222222")
    assert_decision("approve")

    reset()
    el("#pairBar summary").click()
    el("#pairCodeInput").fill("0000-0000")
    run("window.failure='INVALID_PAIRING_CODE'")
    el("#btnPairCode").click()
    expect(el("#notice")).to_contain_text("无效")
    run("window.failure=null")
    el("#btnPairCode").click()
    expect(el(ALLOW)).to_be_enabled()
    assert run("posts.every(p=>p.url==='/api/pair') && posts.length===2")
    expect(el("#pairCodeInput")).to_have_value("")

    pair()
    run("fixture.audit_chain.ok=false;eventRefresh()")
    expect(el("#connection")).to_contain_text("审计记录异常")
    run("window.disconnected=true; eventRefresh()")
    expect(el(ALLOW)).to_be_disabled()
    expect(el(DENY)).to_be_disabled()
    run("window.disconnected=false;fixture.audit_chain.ok=true;eventRefresh()")
    expect(el(ALLOW)).to_be_enabled()
    run("fixture.approvals.unshift({...fixture.approvals[0],id:'apr_333333333333'});eventRefresh()")
    expect(el(ALLOW)).to_have_attribute("data-id", batch()["id"])
    el(DENY).press("Enter")
    expect(el("h1")).to_contain_text("已拒绝")
    assert_decision("reject")

    for error in ["lost", "mismatch"]:
        pair()
        run("window." + error + "=true")
        el(ALLOW).click()
        expect(el("#notice")).to_contain_text("未收到有效回执")
        run("eventRefresh()")
        expect(el(ALLOW)).to_be_disabled()
        assert_decision("approve")

    pair()
    run("window.failure='HUMAN_PRESENCE_FAILED'")
    el(ALLOW).click()
    expect(el("#notice")).to_contain_text("未通过本人验证")
    assert_decision("approve")
    for change in [
        "row.payload.installed='unidentified'", "row.payload.adapter='short'",
        "row.payload.targets.push(row.payload.targets[0])", "row.summary+=' Also send a message'",
        "row.payload_sha256='0'.repeat(64)", "row.target_id='github:demo-owner/main:'+'0'.repeat(64)",
    ]:
        run("(row) => {" + change + ";fixture.approvals=[row];return eventRefresh()}", batch())
        expect(el(".repo")).to_have_count(0)
        expect(el(".risk")).to_contain_text("无法核对同步清单")
        expect(el("#evidence")).to_have_attribute("open", "")
    run("""fixture.approvals[0].payload.targets[0].url='https://invalid.example/org/repo';
        fixture.approvals[0].summary='<img src=x onerror=alert(1)>';eventRefresh()""")
    expect(el(".repo")).to_have_count(0)
    expect(el("#evidence pre")).to_contain_text("invalid.example")
    expect(el("#approvalsList img")).to_have_count(0)
    run("fixture.approvals[0].payload={_truncated:true};eventRefresh()")
    expect(el(ALLOW)).to_be_disabled()
    run("fixture.approvals[0].expires_at='2000-01-01T00:00:00.000Z';eventRefresh()")
    expect(el("[data-decide]")).to_have_count(0)
    expect(el("h1")).to_contain_text("过期")
    for status in ("expired", "approved", "rejected", "consumed"):
        run("s=>{fixture.paired=false;fixture.approvals[0].status=s;return eventRefresh()}", status)
        expect(el("#btnPairHello")).to_be_visible()
        expect(el("[data-decide]")).to_have_count(0)
    el("#tabRuns").click()
    expect(el("#btnPlan")).to_be_visible()
    expect(el("#btnExec")).to_be_visible()
    el("#tabSystem").click()
    expect(el("#btnReconcile")).to_be_visible()
    # A direct link is read-only, pins exactly one ID and survives pairing.
    reset()
    run("""fixture.approvals.push({...fixture.approvals[0],id:'apr_778899aabbcc'});
        location.hash='apr_778899aabbcc'""")
    expect(el(".reference")).to_contain_text("apr_778899aabbcc")
    assert not run("posts.length")
    el("#btnPairHello").click()
    expect(el(ALLOW)).to_have_attribute("data-id", "apr_778899aabbcc")
    assert run("posts.map(x=>x.url)") == ["/api/pair"]
    run("fixture.approvals[1].status='expired';void eventRefresh()")
    expect(el("h1")).to_contain_text("已过期")
    page.clock.fast_forward(41000)
    expect(el("[data-decide]")).to_have_count(0)
    expect(el(".reference")).to_contain_text("apr_778899aabbcc")
    run("location.hash='approval=apr_999999999999'")
    expect(el("h1")).to_contain_text("找不到")
    page.clock.fast_forward(41000)
    expect(el("[data-decide]")).to_have_count(0)
    run("location.hash='apr_123456789abc&decision=approve'")
    expect(el("h1")).to_contain_text("编号无效")
    expect(el("[data-decide]")).to_have_count(0)
    run("location.hash='approval=apr_123456789abc'")
    expect(el(ALLOW)).to_have_attribute("data-id", "apr_123456789abc")
    assert run("posts.length") == 1
    el("#btnAll").click()
    expect(el("#btnAll")).to_be_hidden()
    assert run("posts.length") == 1

    # Use an entirely synthetic switch manifest. No host config is read.
    run(r"""() => {
        const p={ from:'v11-1-demo-aabbccdde',to:'v11-1-ui-112233445',commit:'112233445'.padEnd(40,'6'),
          from_sha256:'a'.repeat(64),to_sha256:'b'.repeat(64),
          selector_before:'c'.repeat(64),dashboard_before:'d'.repeat(64),
          scope:'Only switch selector and idle loopback dashboard 5290. Restore on failure. No other services.' };
        Object.assign(fixture.approvals[0], {
          action:'modify_production',target_id:'D:\\Apps\\CollabHub\\local\\dashboard-release.txt',
          summary:'Only switch idle CollabHub 5290, '+p.from+' -> '+p.to+' commit '+p.commit,
          payload:p
        });
        return eventRefresh();
    }""")
    expect(el("h1")).to_contain_text("切换本机 CollabHub")
    expect(el(".scope")).to_contain_text("v11-1-ui-112233445")
    expect(el(ALLOW)).to_be_enabled()
    expect(el(".risk")).to_contain_text("恢复")
    run("fixture.approvals[0].payload.scope+=' extra';void eventRefresh()")
    expect(el("#evidence")).to_have_attribute("open", "")
    expect(el("#evidence pre")).to_contain_text("extra")
    assert run("posts.length") == 1
    pair()
    run("fixture.approvals[0].expires_at=new Date(Date.now()+2200).toISOString();void eventRefresh()")
    expect(el("#deadline")).to_contain_text("秒到期")
    page.clock.fast_forward(3100)
    expect(el("h1")).to_contain_text("已过期")
    expect(el("[data-decide]")).to_have_count(0)
    assert run("posts.length") == 1
    reset()
    el("#pairBar summary").click()
    el("#pairCodeInput").fill("0000-0000")
    el("#pairCodeInput").press("Enter")
    expect(el(ALLOW)).to_be_enabled()
    assert run("posts.map(x=>x.url)") == ["/api/pair"]
    run("row=>{fixture.approvals=[row];return eventRefresh()}", batch("sample-ui", "sample-ui"))
    expect(el("h1")).to_have_text("将 CollabHub 同步到 GitHub？")
    for text in ("worktrees/sample-ui/collab-hub", "codex/sample-ui", "github.com/demo-owner/collab-hub / main"):
        expect(el(".scope")).to_contain_text(text)
    for row in (batch("sample-ui", "wrong-branch"), batch("..", "..")):
        run("row=>{fixture.approvals=[row];return eventRefresh()}", row)
        expect(el(".risk")).to_contain_text("无法核对同步清单")
        expect(el("#evidence")).to_have_attribute("open", "")
    assert run("posts.length") == 1
    ctx.close()
    assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as driver:
        chrome = driver.chromium.launch(channel="chrome", headless=True)
        check(chrome)
        print("PASS offline approval flows, Chrome", chrome.version)
        chrome.close()
