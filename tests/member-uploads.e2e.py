"""Run both real presets against a disposable loopback server and bare repositories."""
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
import re
import subprocess
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
BINARY = bytes([0, 255, 128, 13, 10, 0, 195, 40])

@contextmanager
def server():
    proc = subprocess.Popen(['node', 'tests/member-upload-fixture.mjs'], cwd=ROOT,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8')
    try:
        origin = proc.stdout.readline().strip()
        assert re.fullmatch(r'http://127\.0\.0\.1:\d+', origin), origin
        yield origin
    finally:
        proc.stdin.close()
        assert proc.wait(timeout=30) == 0


def login(ctx, origin, username):
    res = ctx.request.post(origin+'/api/login', headers={'Origin': origin},
                           data={'username':username, 'password':'member-fixture-password'})
    assert res.ok, res.text()


def exercise(browser, origin, preset, folder):
    member = browser.new_context(viewport={'width':1500,'height':960})
    owner = browser.new_context()
    login(member,origin,'member'); login(owner,origin,'owner')
    api = origin+'/api/repos/'
    headers = {'Origin':origin}
    name, upstream = 'ui-'+preset, 'team-'+preset
    assert member.request.put(origin+'/api/me/appearance', headers=headers,
                              data={'preset':preset,'colorMode':'light'}).ok
    source = owner.request.post(origin+'/api/repos',headers=headers,data={'name':upstream}).json()
    initial = source['branchList'][0]['oid']
    tip = owner.request.put(api+upstream+'/file',headers=headers,
                            data={'branch':'main','expectedHead':initial,'path':'nested/guide','text':'team'}).json()['oid']
    page = member.new_page(); errors=[]
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(origin+'/#/repos')
    expect(page.locator('html')).to_have_attribute('data-preset',preset)
    page.locator('#view [data-action=new-repo]').click()
    create=page.locator('#new-repo-form'); create.locator('[name=name]').fill(name)
    create.locator('[name=initialize]').uncheck(); create.get_by_role('button',name='创建仓库').click()
    upload = page.locator('#view').get_by_role('button',name='上传文件',exact=True)
    upload.click()
    form = page.locator('#dialog[open] #repository-upload-form')
    primary = form.get_by_role('button',name='提交文件',exact=True)
    data_file=folder/'样品.bin'; data_file.write_bytes(BINARY)
    text_file=folder/'说明.txt'; text_file.write_text('检测记录',encoding='utf-8')
    form.locator('[name=directory]').fill('nested')
    form.locator('[type=file]').set_input_files([data_file,text_file]); primary.click()
    expect(form).not_to_be_visible(); expect(page.locator('.file-list')).to_contain_text('样品.bin')
    assert member.request.get(api+name+'/raw',params={'path':'nested/样品.bin'}).body()==BINARY
    # Follow the actual subdirectory view, including its default upload destination.
    upload.click(); expect(form).to_be_visible(); expect(form.locator('[name=directory]')).to_have_value('nested')
    second=folder/'第二个.bin'; second.write_bytes(BINARY[::-1]); form.locator('[type=file]').set_input_files(second)
    primary.click(); expect(form).not_to_be_visible()
    assert member.request.get(api+name+'/raw',params={'path':'nested/第二个.bin'}).body()==BINARY[::-1]

    # Start from an upstream directory. Opening, cancelling and local validation do not prepare a fork.
    page.goto(origin+'/#/repos/'+upstream+'?path=nested'); mutations=[]
    def observe(req):
        if req.method=='POST' and '/api/repos/' in req.url:
            mutations.append(req.url.split('/')[-1])
    page.on('request',observe)
    entry=page.get_by_role('button',name='上传文件并提 PR',exact=True)
    entry.click(); expect(form.locator('[type=file]')).to_be_visible()
    form.get_by_role('button',name='关闭',exact=True).click()
    assert not mutations and len(member.request.get(api+upstream+'/forks').json()['network'])==1
    entry.click(); expect(form).to_be_visible(); form.locator('[type=file]').set_input_files(data_file)
    form.locator('[name=directory]').fill('../invalid')
    propose=form.get_by_role('button',name='提交并发起 PR'); propose.click()
    expect(form.get_by_role('alert')).to_contain_text('路径无效')
    assert not mutations
    form.locator('[name=directory]').fill('nested')

    # Fail each boundary once. Only the failed operation may be repeated.
    failed=set()
    def once(route):
        suffix=route.request.url.split('/')[-1]
        if route.request.method=='POST' and suffix not in failed:
            failed.add(suffix); route.fulfill(status=503, content_type='application/json', body='{"error":"fixture retry '+suffix+'"}')
        else:
            route.continue_()
    page.route('**/api/repos/*/uploads',once); page.route('**/api/repos/*/pulls',once)
    propose.click(); expect(form.get_by_role('alert')).to_contain_text('retry uploads')
    propose.click(); expect(form.get_by_role('alert')).to_contain_text('retry pulls')
    form.get_by_role('button',name='继续打开 PR').click()
    expect(page).to_have_url(re.compile(r'/'+upstream+r'/pulls/\d+$'))
    assert [m for m in mutations if m in ('forks','uploads','pulls')]==['forks','uploads','uploads','pulls','pulls'], mutations
    pull=member.request.get(api+upstream+'/pulls').json()['pulls'][0]
    assert pull['state']=='open' and pull['source']!=upstream
    assert member.request.get(api+pull['source']+'/raw',params={'ref':pull['head'],'path':'nested/样品.bin'}).body()==BINARY
    assert member.request.get(api+upstream+'/branches').json()['branches'][0]['oid']==tip
    expect(page.get_by_role('button',name='合并此请求')).to_have_count(0)
    # The PR tab uses the shared GitHub renderer under both presets. Manual form only offers writable sources.
    page.goto(origin+'/#/repos/'+upstream+'/pulls'); page.get_by_role('link',name='新建合并请求').click()
    select=page.locator('select[name=source]'); expect(select).to_have_value(pull['source'])
    assert upstream not in select.locator('option').all_text_contents()
    assert not errors,errors
    print(preset+' passed: empty repo, subdirectory, binary files, cancellation, validation, fork/upload/PR retries, manual PR entry',flush=True)
    member.close(); owner.close()

if __name__=='__main__':
    with server() as origin, TemporaryDirectory(prefix='gitpolar-picker-') as directory, sync_playwright() as p:
        browser=p.chromium.launch(args=['--no-proxy-server'])
        for preset in ['github','workspace']:
            exercise(browser,origin,preset,Path(directory))
        browser.close()
