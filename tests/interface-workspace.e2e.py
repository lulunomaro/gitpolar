"""Exercise the real preset, profile, repository and business navigation in Chromium."""
import base64,io,os,socket,subprocess,sys,time,json
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import build_opener,ProxyHandler
from PIL import Image
from playwright.sync_api import sync_playwright,expect

ROOT=Path(__file__).resolve().parents[1];ART=Path(sys.argv[1]) if len(sys.argv)>1 else ROOT/'artifacts'/'interface-ui';ART.mkdir(parents=True,exist_ok=True)

def repository_motion(page):
    nav = page.locator('#top-nav')
    menu = page.locator('#menu-toggle')
    # Freeze the marker partway across the header, then change destinations before it lands.
    page.evaluate("""() => {
        const nav = document.querySelector('#top-nav');
        const samples = window.markerSamples = [];
        window.markerObserver = new MutationObserver(() => {
            const marker = nav.querySelector('.gp-travel-line');
            const animation = marker?.getAnimations()[0];
            if (!animation || samples.at(-1)?.marker === marker) return;
            animation.pause(); animation.currentTime = 0;
            const start = marker.getBoundingClientRect().x;
            animation.currentTime = 110;
            samples.push({marker, start, middle: marker.getBoundingClientRect().x});
            nav.dataset.samples = samples.length;
        });
        markerObserver.observe(nav, {childList: true});
    }""")
    nav.get_by_text('问题').click()
    expect(nav).to_have_attribute('data-samples', '1')
    nav.get_by_text('提交图', exact=True).click()
    expect(nav).to_have_attribute('data-samples', '2')
    first, second = page.evaluate('markerSamples.map(({start, middle}) => [start, middle])')
    assert abs(first[1] - first[0]) > 10 and abs(second[0] - first[1]) < 2, (first, second)
    page.evaluate('markerObserver.disconnect()')

    # Changing the OS preference during a gesture must restore the actual tab and release the button.
    menu.hover(); page.mouse.down()
    expect(menu).to_have_attribute('data-gp-press', 'held')
    page.emulate_media(reduced_motion='reduce')
    expect(page.locator('[data-gp-press], [data-gp-line], .gp-travel-line')).to_have_count(0)
    assert nav.locator('[aria-current=page]').evaluate("e => getComputedStyle(e, '::after').visibility") == 'visible'
    page.mouse.move(1, 1); page.mouse.up()
    page.emulate_media(reduced_motion='no-preference')
    menu.focus(); page.keyboard.down('Space')
    expect(menu).to_have_attribute('data-gp-press', 'held')
    page.keyboard.up('Space'); expect(page.locator('#navigation[open]')).to_be_visible()
    page.keyboard.press('Escape'); expect(menu).to_be_focused()
    nav.get_by_text('代码', exact=True).click(); expect(page.locator('.file-list')).to_be_visible()


def lazy_cad_preview(origin, owner):
    # CAD files are committed through native Git. Use a disposable account token on this fixture server.
    result = owner.request.post(origin + '/api/tokens', headers={'Origin': origin}, data={'name': 'CAD browser test'})
    assert result.ok, result.text()
    basic = base64.b64encode(('polar:' + result.json()['token']).encode()).decode()
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0', GIT_CONFIG_COUNT='1',
               GIT_CONFIG_KEY_0='http.extraHeader', GIT_CONFIG_VALUE_0='Authorization: Basic ' + basic)
    stl = '\n'.join(['solid sample', 'facet normal 0 0 1', 'outer loop', 'vertex 0 0 0',
                     'vertex 20 0 0', 'vertex 0 20 0', 'endloop', 'endfacet', 'endsolid sample'])
    with TemporaryDirectory(prefix='gitpolar-cad-ui-') as work:
        def git(*args):
            subprocess.run(['git', '-c', 'http.proxy=', '-c', 'credential.helper=', *args],
                           cwd=work, env=env, check=True, capture_output=True)
        git('clone', '--quiet', origin + '/polar-lab/robot-mechanical.git', '.')
        (Path(work) / 'sample.stl').write_bytes(stl.encode())
        assembly = ROOT / 'node_modules/occt-import-js/test/testfiles/cax-if/as1-oc-214.stp'
        (Path(work) / 'assembly.stp').write_bytes(assembly.read_bytes())
        git('add', '--', 'sample.stl', 'assembly.stp')
        git('-c', 'user.name=Polar', '-c', 'user.email=polar@gitpolar.local', 'commit', '-qm', 'Add CAD preview fixtures')
        git('push', '--quiet', 'origin', 'HEAD:main')
    page = owner.new_page()
    requests = []
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('request', lambda request: requests.append(request.url))
    try:
        page.goto(origin + '/#/')
        expect(page.locator('.gh-home-feed')).to_be_visible()
        page.goto(origin + '/#/repos/robot-mechanical?path=README.md')
        expect(page.locator('.code-body')).to_be_visible()
        page.goto(origin + '/#/repos/robot-mechanical/graph')
        expect(page.locator('.git-graph-page')).to_be_visible()
        page.goto(origin + '/#/repos/robot-mechanical')
        page.locator('.file-list').get_by_role('link', name='sample.stl').click()
        viewer = page.locator('[data-cad-viewer]')
        load = viewer.get_by_role('button', name='加载三维预览')
        expect(load).to_be_visible()
        assert origin + '/cad-engine.js' not in requests and origin + '/cad-worker.js' not in requests
        load.click()
        expect(viewer).to_have_attribute('data-state', 'ready', timeout=20000)
        expect(viewer).to_have_attribute('data-meshes', '1')
        expect(viewer.locator('canvas')).to_be_visible()
        assert requests.count(origin + '/cad-engine.js') == 1 and origin + '/cad-worker.js' in requests
        expect(viewer.locator('.viewer-status')).not_to_contain_text('外形尺寸')
        expect(viewer.locator('.step-dimension-guides')).to_have_count(0)
        page.goto(origin + '/#/repos/robot-mechanical?path=assembly.stp')
        load.click()
        expect(viewer).to_have_attribute('data-state', 'ready', timeout=30000)
        dimensions = 'X 200 mm · Y 150 mm · Z 84 mm'
        expect(viewer.locator('.viewer-status')).to_contain_text(dimensions)
        labels = ['X:200.00 mm', 'Y:150.00 mm', 'Z:84.00 mm']
        guides = viewer.locator('.step-dimension-guides')
        expect(guides.locator('text')).to_have_text(labels)
        x_ruler = guides.locator('[data-axis=X] path')
        first_projection = x_ruler.get_attribute('d')
        viewer.locator('[data-view="top"]').click()
        expect(x_ruler).not_to_have_attribute('d', first_projection)
        expect(guides.locator('text')).to_have_text(labels)
        expect(viewer.locator('.viewer-status')).to_contain_text(dimensions)
        page.goto(origin + '/procurement/#import')
        page.locator('#pc-import-files').set_input_files(assembly)
        page.locator('[data-pc="stage-preview"]').click()
        expect(page.locator('#pc-stage-preview .viewer-meta')).to_contain_text(dimensions, timeout=30000)
        expect(page.locator('#pc-stage-preview .step-dimension-guides text')).to_have_text(labels)
        assert not errors, errors
    finally:
        page.close()


def collaboration_ui(origin,browser,owner,errors):
    headers={'Origin':origin}
    password='local-browser-review-fixture'
    assert owner.request.post(origin+'/api/users',data={'username':'reviewwriter','password':password,'role':'writer'},headers=headers).ok
    assert owner.request.post(origin+'/api/repos',data={'name':'review-ui'},headers=headers).ok
    assert owner.request.post(origin+'/api/repos/review-ui/branches',data={'name':'revision','from':'main'},headers=headers).ok
    writer=browser.new_context(viewport={'width':1280,'height':900})
    try:
        assert writer.request.post(origin+'/api/login',data={'username':'reviewwriter','password':password},headers=headers).ok
        assert writer.request.put(origin+'/api/repos/review-ui/file',data={'branch':'revision','path':'revision.txt','text':'release candidate'},headers=headers).ok
        def page(ctx,path):
            tab=ctx.new_page();tab.on('pageerror',lambda e:errors.append(str(e)));tab.goto(origin+path);return tab
        author=page(writer,'/#/repos/review-ui/pulls')
        author.get_by_role('link',name='新建合并请求',exact=True).click()
        author.get_by_label('源分支').select_option('revision')
        author.get_by_label('标题',exact=True).fill('Review team changes')
        author.get_by_role('button',name='创建合并请求').click()
        expect(author.get_by_role('heading',name='Review team changes #1')).to_be_visible()
        reviewer=page(owner,'/#/pulls');reviewer.get_by_role('link',name='Review team changes').click()
        reviewer.get_by_role('link',name='文件更改').click();reviewer.get_by_role('link',name='revision.txt',exact=True).click()
        expect(reviewer.locator('.co-diff')).to_contain_text('+release candidate')
        reviewer.get_by_role('link',name='讨论').click();reviewer.get_by_label('评审意见').fill('Ready for integration')
        reviewer.get_by_role('button',name='提交评审').click();expect(reviewer.locator('.co-comment')).to_contain_text('Ready for integration')
        reviewer.screenshot(path=str(ART/'pull-review.png'),full_page=True)
        reviewer.get_by_role('button',name='合并此请求').click();expect(reviewer.locator('.co-state.merged')).to_be_visible()
        author.goto(origin+'/#/notifications');expect(author.get_by_role('link',name='Review team changes',exact=True)).to_be_visible()
        author.get_by_role('link',name='Review team changes',exact=True).click();expect(author.locator('.co-state.merged')).to_be_visible()
        for width in [320,390]:
            reviewer.set_viewport_size({'width':width,'height':900})
            for area,title in [('pulls/1','Review team changes #1'),('个派生仓库','派生仓库'),('个分支','分支'),('projects','项目'),('actions','自动化'),('security','安全与质量'),('packages','软件包')]:
                reviewer.goto(origin+'/#/repos/review-ui/'+area);expect(reviewer.get_by_role('heading',name=title,exact=True).first).to_be_visible()
                assert reviewer.evaluate('document.documentElement.scrollWidth<=innerWidth'),(area,width)
        reviewer.close();author.close()
    finally: writer.close()

def run(origin,browser,data_dir):
    ctx=browser.new_context(viewport={'width':1440,'height':960},locale='zh-CN',color_scheme='light')
    errors=[]
    def post(path,body):
        res=ctx.request.post(origin+path,data=body,headers={'Origin':origin});assert res.ok,(res.status,res.text());return res
    post('/api/setup',{'username':'polar','password':'github-style-fixture','name':'Polar'})
    for name,desc in [('robot-mechanical','RoboMaster 机械设计与 SolidWorks 装配版本管理'),('robot-firmware','Control firmware and team development'),('team-docs','Team documentation and engineering notes')]:
        post('/api/repos',{'name':name,'description':desc})
    post('/api/repos',{'name':'activity-albums','kind':'album','description':'活动影像 · 团队相册'})
    post('/api/repos/robot-mechanical/issues',{'title':'装配体预览与图纸审核','body':'Review the current CAD design and its assembly dependencies.'})
    post('/api/users',{'username':'member','password':'github-style-fixture','role':'writer'})
    other=browser.new_context();res=other.request.post(origin+'/api/login',data={'username':'member','password':'github-style-fixture'},headers={'Origin':origin});assert res.ok
    peer_repo=other.request.post(origin+'/api/repos',data={'name':'member-owned'},headers={'Origin':origin});assert peer_repo.ok
    post('/api/repos/member-owned/preferences',{'kind':'star','enabled':True})
    res=other.request.post(origin+'/api/repos/robot-mechanical/issues',data={'title':'Member fixture issue','body':'Created by a teammate'},headers={'Origin':origin});assert res.ok;other.close()
    res=ctx.request.put(origin+'/api/profiles/member/follow',headers={'Origin':origin});assert res.ok
    post('/api/repos/robot-mechanical/branches',{'name':'design/preview','from':'main'})
    bare=str(Path(data_dir)/'个仓库'/'polar-lab'/'robot-mechanical.git')
    subprocess.run(['git','--git-dir='+bare,'tag','v1.0','main'],check=True,creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
    page=ctx.new_page();page.set_default_timeout(12000);page.on('pageerror',lambda e:errors.append(str(e)))
    page.goto(origin+'/#/')
    expect(page.locator('.gh-home-feed h1')).to_have_text('首页');expect(page.locator('.gh-feed-card')).not_to_have_count(0)
    assert page.evaluate('getComputedStyle(document.querySelector(".workspace-rail")).display')=='none'
    expect(page.locator('.gh-sidebar-account strong')).to_have_text('Polar')
    expect(page.locator('#gh-side-repos')).to_contain_text('robot-mechanical')
    expect(page.locator('#gh-side-repos')).not_to_contain_text('member-owned')
    expect(page.locator('.gh-show-more')).to_have_attribute('href','#/profile/repositories')
    page.locator('[data-action="search"]:visible').first.click();page.locator('#search-query').fill('我的仓库')
    page.locator('#search-results a').first.click();expect(page.locator('#gh-profile-repos')).to_contain_text('robot-mechanical')
    expect(page.locator('#gh-profile-repos')).not_to_contain_text('member-owned');page.goto(origin+'/#/')
    page.screenshot(path=str(ART/'github-dashboard.png'),full_page=True)
    page.get_by_role('link',name='我的关注',exact=True).click();expect(page.locator('.gh-home-tabs [aria-current=page]')).to_have_text('我的关注');expect(page.locator('.gh-feed-items')).to_contain_text('Member fixture issue');expect(page.locator('.gh-feed-items')).not_to_contain_text('装配体预览与图纸审核')
    page.goto(origin+'/#/')
    page.locator('.account-trigger').click();page.get_by_role('link',name='我的个人资料',exact=True).click();expect(page.locator('.gh-profile-sidebar h1')).to_contain_text('polar')
    page.wait_for_selector('.gh-heatmap');expect(page.locator('.gh-contributions h2')).to_contain_text('贡献')
    page.screenshot(path=str(ART/'github-profile.png'),full_page=True)
    page.locator('#gh-contribution-year').select_option('2025');expect(page.locator('.gh-contributions h2')).to_contain_text('2025')
    page.goto(origin+'/#/users/member');expect(page.locator('.gh-profile-sidebar h1')).to_contain_text('member');expect(page.get_by_role('button',name='管理置顶仓库')).to_have_count(0)
    page.goto(origin+'/#/profile');expect(page.locator('.gh-contributions')).to_be_visible()
    page.get_by_role('link',name='编辑个人资料',exact=True).click();expect(page.locator('#gh-profile-form')).to_be_visible()
    page.locator('#gh-profile-form [name=bio]').fill('RoboMaster · CAD, code and photos')
    page.locator('#gh-profile-form [name=location]').fill('Polar Lab')
    page.get_by_role('button',name='更新个人资料').click();expect(page.locator('#toast')).to_have_text('个人资料已更新。')
    page.get_by_role('link',name='查看我的个人资料').click();expect(page.locator('.gh-bio')).to_have_text('RoboMaster · CAD, code and photos')
    page.get_by_role('button',name='管理置顶仓库').click();page.locator('#gh-pins-form [value=robot-mechanical]').check();page.get_by_role('button',name='保存置顶设置').click();expect(page.locator('.gh-pinned')).to_have_count(1)
    page.goto(origin+'/#/settings/appearance');expect(page.locator('.gh-preset-choice[data-preset=github]')).to_have_attribute('aria-pressed','true')
    page.screenshot(path=str(ART/'github-appearance.png'),full_page=True)
    page.locator('.gh-preset-choice[data-preset=workspace]').click();expect(page.locator('html')).to_have_attribute('data-preset','workspace')
    page.goto(origin+'/#/');expect(page.locator('.workspace-rail')).to_be_visible();expect(page.locator('.workspace-pane-head')).not_to_have_count(0)
    page.screenshot(path=str(ART/'saved-workspace.png'),full_page=True)
    page.goto(origin+'/#/settings/appearance');page.locator('.gh-preset-choice[data-preset=github]').click();expect(page.locator('html')).to_have_attribute('data-preset','github')
    page.locator('[data-gh-action=color][data-mode=dark]').click();expect(page.locator('html')).to_have_attribute('data-theme','dark')
    page.goto(origin+'/#/');expect(page.locator('.gh-home-feed')).to_be_visible();page.screenshot(path=str(ART/'github-dashboard-dark.png'),full_page=True)
    page.goto(origin+'/#/settings/appearance');page.locator('[data-gh-action=color][data-mode=light]').click();expect(page.locator('html')).to_have_attribute('data-theme','light')
    page.goto(origin+'/#/repos/robot-mechanical');expect(page.locator('.file-list')).to_be_visible();expect(page.locator('#top-nav')).to_contain_text('提交图');page.screenshot(path=str(ART/'github-repository.png'),full_page=True)
    repository_motion(page)
    about=page.locator('.repo-about').bounding_box();files=page.locator('.repo-files').bounding_box();assert about['x']>files['x']+files['width'],(about,files)
    page.get_by_role('button',name='查找文件',exact=True).click();page.locator('#search-query').fill('README');expect(page.locator('.search-hit')).to_have_count(1);page.locator('.search-hit').click();expect(page.locator('.code-body')).to_be_visible();page.goto(origin+'/#/repos/robot-mechanical')
    page.locator('.branch-picker summary').click();expect(page.get_by_role('tab',name='分支',exact=True)).to_be_visible();page.get_by_role('tab',name='标签',exact=True).click();page.get_by_role('searchbox',name='查找标签',exact=True).fill('v1');page.get_by_role('searchbox',name='查找标签',exact=True).press('Enter');expect(page.locator('.version-banner')).to_contain_text('当前标签 v1.0');expect(page.locator('.file-list')).to_be_visible();page.locator('.branch-picker summary').click();expect(page.get_by_role('tab',name='标签',exact=True)).to_have_attribute('aria-selected','true');page.keyboard.press('Escape')
    page.goto(origin+'/#/repos/robot-mechanical');page.locator('.branch-picker summary').click();page.get_by_role('searchbox',name='查找分支',exact=True).fill('design/preview');page.get_by_role('searchbox',name='查找分支',exact=True).press('ArrowDown');page.keyboard.press('Enter');expect(page.locator('.branch-picker summary')).to_contain_text('design/preview')
    page.goto(origin+'/#/repos/robot-mechanical/issues');expect(page.locator('.gh-issue-sidebar')).to_be_visible();expect(page.locator('.gh-issue-list > li')).to_have_count(2);page.get_by_role('link',name='我创建的',exact=True).click();expect(page.locator('.gh-issue-list > li')).to_have_count(1)
    page.locator('#gh-list-search input').fill('is:issue author:member');page.locator('#gh-list-search input').press('Enter');expect(page.locator('.gh-issue-list')).to_contain_text('Member fixture issue');expect(page.locator('.gh-issue-list')).not_to_contain_text('装配体预览与图纸审核');page.get_by_role('link',name='紧凑显示密度',exact=True).click();expect(page.locator('.gh-compact-list')).to_be_visible();page.screenshot(path=str(ART/'github-issues.png'),full_page=True)
    page.goto(origin+'/#/repos/robot-mechanical/pulls');expect(page.locator('.gh-pulls-page')).to_contain_text('新建合并请求')
    page.goto(origin+'/#/repos/robot-mechanical/wiki');expect(page.locator('.markdown')).to_contain_text('README.md')
    page.goto(origin+'/#/repos/robot-mechanical/security');expect(page.get_by_role('heading',name='代码扫描告警')).to_be_visible()
    page.goto(origin+'/#/repos/robot-mechanical/graph');expect(page.locator('.git-graph-page')).to_be_visible()
    page.goto(origin+'/procurement/');expect(page.locator('.gp-global')).to_be_visible();expect(page.locator('#tabs')).to_be_visible();assert page.locator('#tabs').evaluate('(e)=>getComputedStyle(e).position')=='static';assert page.locator('body').evaluate('(e)=>getComputedStyle(e).paddingLeft')=='0px';page.screenshot(path=str(ART/'github-procurement.png'),full_page=True)
    page.get_by_role('button',name='打开用户菜单',exact=True).click();expect(page.locator('#gp-account[open]')).to_be_visible();expect(page.get_by_role('button',name='退出登录',exact=True)).to_be_visible();page.keyboard.press('Escape');expect(page.locator('#gp-account')).not_to_be_visible()
    page.goto(origin+'/admin/');expect(page.locator('.gp-global')).to_be_visible();expect(page.locator('#workspace')).to_be_visible();expect(page.locator('#page')).to_have_attribute('aria-busy','false');page.screenshot(path=str(ART/'github-admin.png'),full_page=True)
    page.goto(origin+'/albums/?repo=activity-albums');expect(page.locator('.gp-global')).to_be_visible();expect(page.locator('#upload')).to_be_visible()
    page.goto(origin+'/#/profile');page.set_viewport_size({'width':390,'height':844});expect(page.locator('.gh-profile-sidebar h1')).to_be_visible();assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
    page.screenshot(path=str(ART/'github-profile-mobile.png'),full_page=True)
    page.goto(origin+'/#/');expect(page.locator('.gh-home-feed')).to_be_visible();assert page.evaluate('document.documentElement.scrollWidth<=innerWidth');page.screenshot(path=str(ART/'github-dashboard-mobile.png'),full_page=True)
    page.goto(origin+'/#/settings/appearance');expect(page.locator('.gh-preset-choice')).to_have_count(2);assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
    page.goto(origin+'/#/issues');page.get_by_role('button',name='新建问题',exact=True).click();page.locator('#new-issue-form [name=repository]').select_option('team-docs');page.locator('#new-issue-form [name=title]').fill('Issue in the selected repository');page.get_by_role('button',name='创建问题',exact=True).click();expect(page.locator('.detail-title')).to_contain_text('Issue in the selected repository');assert '/repos/team-docs/issues/' in page.url
    for width in [390,320]:
        page.set_viewport_size({'width':width,'height':844})
        for key,path,ready in [('repo','/#/repos/robot-mechanical','.file-list'),('issues','/#/repos/robot-mechanical/issues','.gh-issue-list'),('pulls','/#/pulls','.gh-pulls-page'),('procurement','/procurement/','#tabs'),('admin','/admin/','#workspace'),('album','/albums/?repo=activity-albums','#upload')]:
            page.goto(origin+path);expect(page.locator(ready)).to_be_visible();assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'),(width,key,page.evaluate('document.documentElement.scrollWidth'))
            if width==390:page.screenshot(path=str(ART/(key+'-mobile.png')),full_page=True)
            if key=='repo':
                page.locator('.tree-visibility').click();expect(page.locator('.repo-tree')).to_be_visible();page.locator('.tree-visibility').click();expect(page.locator('.repo-tree')).not_to_be_visible()
        page.get_by_role('button',name='打开导航菜单',exact=True).click();expect(page.locator('#gp-navigation[open]')).to_be_visible();page.keyboard.press('Escape')
    lazy_cad_preview(origin, ctx)
    collaboration_ui(origin,browser,ctx,errors)
    assert not errors,errors
    ctx.close()
    guest=browser.new_context(viewport={'width':1440,'height':960});p=guest.new_page();p.goto(origin+'/login/');expect(p.locator('.login-card')).to_be_visible();assert p.locator('.login-page').evaluate('(e)=>getComputedStyle(e,"::after").backgroundImage')=='none';p.screenshot(path=str(ART/'github-login-desktop.png'),full_page=True);p.set_viewport_size({'width':390,'height':844});assert p.evaluate('document.documentElement.scrollWidth<=innerWidth');p.screenshot(path=str(ART/'github-login.png'),full_page=True);guest.close()
    print(json.dumps({'lazyCADRendered':True,'browserPullReviewAndMerge':True,'dashboard':True,'profileSaved':True,'realContributions':True,'savedPresetRestored':True,'darkTheme':True,'repositoryAndGraph':True,'businessPages':True,'followingFeed':True,'tagAndBranchKeyboard':True,'yearSelection':True,'authorSearchAndDensity':True,'globalIssueRepositorySelection':True,'businessAccountDrawer':True,'mobileWidths':[320,390],'mobileOverflow':False,'browserErrors':errors}))

if __name__=='__main__':
 with TemporaryDirectory(prefix='gitpolar-github-ui-') as temp,socket.socket() as s:
    s.bind(('127.0.0.1',0));port=s.getsockname()[1];s.close();origin=f'http://127.0.0.1:{port}'
    env=dict(os.environ,NODE_ENV='test',AUTH_PROVIDER='local',DATA_DIR=temp,HOST='127.0.0.1',PORT=str(port),APP_ORIGIN=origin,APP_ORIGIN_ALIASES='',FEISHU_APP_ID='',FEISHU_APP_SECRET='',GITPOLAR_ALBUM_PYTHON=sys.executable)
    with (ART/'ui-server.log').open('w') as logs:
      server=subprocess.Popen(['node','server.mjs'],cwd=ROOT,env=env,stdout=logs,stderr=logs)
      try:
       client=build_opener(ProxyHandler({}))
       for _ in range(100):
        try:
          with client.open(origin+'/api/health',timeout=1):break
        except OSError:time.sleep(.1)
       else:raise RuntimeError('Preview server did not start')
       with sync_playwright() as p:
          browser=p.chromium.launch(args=['--no-proxy-server']);run(origin,browser,temp);browser.close()
      finally:server.terminate();server.wait(timeout=10)
