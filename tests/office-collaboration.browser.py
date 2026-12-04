"""Two real browser sessions on plain LAN-style HTTP. Run with Python Playwright and Edge installed."""
from pathlib import Path
from urllib.parse import quote, urlencode
from xml.etree import ElementTree as ET
from playwright.sync_api import sync_playwright
import io, json, os, socket, subprocess, tempfile, time, zipfile

ROOT=Path(__file__).resolve().parents[1]
W='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
PASSWORD='test-only-password'

def content(data):
    root=ET.fromstring(zipfile.ZipFile(io.BytesIO(data)).read('word/document.xml'))
    return ''.join(t.text or '' for t in root.iter(W+'t'))

def downloaded_docx(page):
    with page.expect_download() as event: page.locator('#local').click()
    return Path(event.value.path()).read_bytes()

def download(page): return content(downloaded_docx(page))

def bold_text(page):
    body=ET.fromstring(zipfile.ZipFile(io.BytesIO(downloaded_docx(page))).read('word/document.xml'))
    return ''.join(''.join(t.text or '' for t in r.iter(W+'t')) for r in body.iter(W+'r') if r.find(W+'rPr/'+W+'b') is not None)

def eventually(page, predicate, seconds=15):
    until=time.monotonic()+seconds
    while time.monotonic()<until:
        if predicate(): return
        page.wait_for_timeout(250)
    raise AssertionError('Timed out: '+page.locator('#state').inner_text()+' / '+page.locator('#workspace').inner_text()[:240]);

def run(start_server=None):
    with tempfile.TemporaryDirectory(prefix='gitpolar-cloud-word-') as tmp, sync_playwright() as pw:
        with socket.socket() as s: s.bind(('127.0.0.1',0)); port=s.getsockname()[1]
        origin=f'http://gitpolar.test:{port}'
        env=dict(os.environ,DATA_DIR=str(Path(tmp)/'data'),PORT=str(port),HOST='127.0.0.1',APP_ORIGIN=origin,NODE_ENV='test',AUTH_PROVIDER='local',WORKSPACE_NAME='polar-lab')
        log=open(Path(tmp)/'server.log','w',encoding='utf8')
        def start():
            if start_server: return start_server(port,origin)
            return subprocess.Popen(['node','server.mjs'],cwd=ROOT,env=env,stdout=log,stderr=log)
        proc=start()
        browser=pw.chromium.launch(channel='msedge',headless=True,args=['--no-proxy-server','--host-resolver-rules=MAP gitpolar.test 127.0.0.1','--disable-background-networking'])
        pages=[];errors=[]
        def client():
            page=browser.new_context(viewport={'width':1440,'height':900}).new_page();pages.append(page);page.set_default_timeout(12000)
            page.on('pageerror',lambda e: errors.append(str(e)[:400]));page.on('console',lambda m: errors.append(m.text[:240]) if m.type=='error' and 'net::' not in m.text else None)
            page.goto(origin+'/api/health');assert not page.evaluate('isSecureContext');return page
        def api(page,route,body,status=200):
            got=page.evaluate('async ([url,body])=>{const r=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});return [r.status,await r.json()]}',[route,body]);assert got[0]==status,got;return got[1]
        repo='机械培训'; file='协作讲义.docx'; base='/api/repos/'+quote(repo)
        def ready(page,url):
            page.goto(url);page.locator('#share').wait_for(state='visible')
        def type_at_end(page,text):
            page.locator('[contenteditable="true"]').first.focus();page.keyboard.press('Control+End');page.keyboard.insert_text(text)
        try:
            a,b,c=client(),client(),client()
            api(a,'/api/setup',{'username':'editor','password':PASSWORD},201)
            api(a,'/api/repos',{'name':repo},201)
            for user,role,page in [('writer','writer',b),('reader','reader',c)]:
                api(a,'/api/users',{'username':user,'role':role,'password':PASSWORD},201);api(page,'/api/login',{'username':user,'password':PASSWORD})
            a.goto(origin+'/#/repos/'+quote(repo));a.get_by_role('link',name='新建 Word').first.click();a.locator('#new-name').fill(file);a.locator('#create').click();a.locator('#share').wait_for(state='visible');a.locator('#share').click();link=a.locator('#share-link').input_value();assert 'ref=' not in link and 'new=' not in link;a.locator('#close-share').click()
            ready(b,link);eventually(a,lambda:'2 人在线' in a.locator('#people').inner_text());print('Shared link and two online identities',flush=True)
            # Both replicas edit the same empty paragraph with communication held until both have typed.
            blocked='**/office/changes?**';a.route(blocked,lambda r:r.abort());b.route(blocked,lambda r:r.abort())
            type_at_end(a,'轮组设计');type_at_end(b,'轴承选型');a.wait_for_timeout(420);a.unroute(blocked);b.unroute(blocked)
            def merged(page):
                text=download(page);return '轮组设计' in text and '轴承选型' in text
            eventually(a,lambda:merged(a) and merged(b));assert download(a)==download(b);print('Concurrent same-paragraph Chinese input converged:',download(a),flush=True)
            a.locator('[contenteditable="true"]').first.focus();a.keyboard.press('Control+End');a.keyboard.press('Enter');a.keyboard.press('Control+b');a.keyboard.insert_text('装配注意事项');a.keyboard.press('Control+b')
            eventually(b,lambda:'装配注意事项' in bold_text(b));print('New paragraph and bold formatting replicated',flush=True)
            a.locator('[contenteditable="true"]').first.focus();a.keyboard.press('Control+End');a.keyboard.press('ArrowLeft')
            eventually(b,lambda:b.locator('.docx-remote-caret').count()>0);a.keyboard.press('Control+s');assert not a.locator('#commit-dialog').is_visible();print('Remote caret and draft save shortcut verified',flush=True)
            if shot:=os.getenv('GP_OFFICE_PROOF'): b.screenshot(path=shot)

            c.goto(origin+'/#/repos/'+quote(repo)+'?'+urlencode({'branch':'main','path':file}));c.get_by_role('link',name='查看 Word').first.click();c.locator('#share').wait_for(state='visible');eventually(c,lambda:merged(c));assert c.locator('#save').is_hidden()
            query=urlencode({'branch':'main','path':file});snapshot=c.evaluate('async url=>(await fetch(url)).headers.get("x-office-id")',base+'/office/room?'+query)
            assert c.evaluate('async url=>(await fetch(url,{method:"PUT",body:new Uint8Array([0,0])})).status',base+'/office/changes?'+query+'&room='+snapshot)==403
            a.reload();a.locator('#share').wait_for(state='visible');assert merged(a);print('Autosave after reload and reader permissions',flush=True)
            a.context.set_offline(True);type_at_end(a,'断线补写');type_at_end(b,'队友补充');b.wait_for_timeout(750);a.context.set_offline(False);eventually(a,lambda:'断线补写' in download(b) and '队友补充' in download(a));print('Offline changes merged after reconnection',flush=True)
            a.locator('#save').click();a.locator('#message').fill('机械组审阅版本');a.locator('#confirm').click();a.locator('#commit-dialog').wait_for(state='hidden');persisted=download(a)
            reply=a.evaluate('async url=>{const r=await fetch(url);return Array.from(new Uint8Array(await r.arrayBuffer()))}',base+'/office/document?'+urlencode({'ref':'main','path':file}));assert content(bytes(reply))==persisted
            context=a.evaluate('async url=>(await fetch(url)).json()',base+'/context?ref=main');oid=context['revision']['oid'];api(a,base+'/branches',{'name':'training','from':oid},201)
            ready(b,link.replace('branch=main','branch=training'));type_at_end(b,'仅培训分支');eventually(b,lambda:'草稿已自动保存' in b.locator('#state').inner_text());b.locator('#save').click();b.locator('#confirm').click();b.locator('#commit-dialog').wait_for(state='hidden');assert '仅培训分支' not in download(a)
            c.goto(origin+'/office/?'+urlencode({'repo':repo,'path':file,'ref':oid}));c.locator('#local').wait_for(state='visible');assert c.locator('#share').is_hidden() and c.locator('#save').is_hidden() and download(c)==persisted
            type_at_end(a,'重启前的草稿');eventually(a,lambda:'草稿已自动保存' in a.locator('#state').inner_text());proc.terminate();proc.wait(7);proc=start();time.sleep(.5);ready(a,link);assert '重启前的草稿' in download(a)
            print('Git checkpoints, isolated branches, read-only history and restart recovery passed',flush=True)
        except BaseException:
            print('Page diagnostics',[(p.url,p.locator('#state').all_text_contents(),p.locator('.gp-message').all_text_contents()) for p in pages],errors[-8:],flush=True);log.flush();print(Path(log.name).read_text(encoding='utf8',errors='replace')[-2200:],flush=True);raise
        finally:
            browser.close();proc.terminate();proc.wait(8);log.close()

if __name__=='__main__':run()
