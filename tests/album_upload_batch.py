"""Album batch regressions that need real browser file handles and interruptible HTTP transfers."""
from collections import Counter
import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect


def exercise_upload_batch(editor, owner, member, origin, image):
    created = owner.request.post(origin + '/api/repos', data={'name': 'photo-batch', 'kind': 'album'}, headers={'Origin': origin})
    assert created.ok
    api = origin + '/api/repos/photo-batch/album'
    editor.goto(origin + '/albums/?repo=photo-batch')
    editor.locator('#upload').click()
    pick = editor.locator('#file-input')
    photo = image(1)
    # Selecting a full queue must leave offscreen originals undecoded and keep visible nodes on append.
    pick.set_input_files([{**photo, 'name': f'{i}.png'} for i in range(201)])
    expect(editor.locator('.queue-row')).to_have_count(200)
    expect(editor.locator('#compose-status')).to_contain_text('最多')
    thumbnail = editor.locator('.queue-row img').first
    expect(thumbnail).to_have_attribute('src', re.compile(r'^blob:'))
    thumbnail.evaluate('img => img.decode()')
    assert 0 < editor.locator('.queue-row img[src]').count() < 20
    editor.locator('.queue-row').last.scroll_into_view_if_needed()
    expect(editor.locator('.queue-row img').last).to_have_attribute('src', re.compile(r'^blob:'))
    editor.locator('#clear-queue').click()

    names = ['done.png', 'busy.png', 'broken.png', 'lost.png', 'last.png']
    originals = {name: image(i) for i, name in enumerate(names)}
    pick.set_input_files([{**originals[name], 'name': name, **({'buffer': b'invalid PNG'} if name == 'broken.png' else {})} for name in names])
    editor.locator('#activity-name').fill('批量测试')
    editor.locator('#pr-title').fill('训练照片')
    editor.locator('#pr-description').fill('周末训练')
    initial = True
    calls = Counter()
    held = []

    def route_upload(route):
        name = parse_qs(urlsplit(route.request.url).query)['name'][0]
        if initial and name != 'done.png':
            held.append(route)
            return
        calls[name] += 1
        if name == 'busy.png' and calls[name] == 1:
            route.fulfill(status=429, json={'error': '稍后重试'})
        elif name == 'lost.png' and calls[name] == 1:
            # The NAS accepted the original but the browser never received its receipt.
            response = route.fetch()
            assert response.status == 201
            route.abort('connectionreset')
        else:
            route.continue_()

    editor.route('**/pulls/uploads?*', route_upload)
    submit = editor.locator('#submit-pr')
    submit.click()
    expect(editor.locator('#queue-count')).to_have_text('已就绪 1 / 5 张')
    expect(editor.locator('#upload-progress')).to_be_visible()
    editor.locator('#pause-upload').click()
    expect(submit).to_have_text('继续上传')
    for route in held:
        route.abort()
    initial = False
    editor.get_by_role('button', name='关闭投稿').click()
    editor.locator('#upload').click()
    expect(editor.locator('#pr-description')).to_have_value('周末训练')
    expect(editor.locator('#queue-count')).to_have_text('已就绪 1 / 5 张')
    submit.click()
    expect(submit).to_have_text('重试并提交', timeout=30000)
    expect(editor.locator('#queue-count')).to_have_text('已就绪 4 / 5 张')
    expect(editor.locator('[data-state=failed]')).to_contain_text('broken.png')
    assert calls == {'done.png': 1, 'busy.png': 2, 'broken.png': 1, 'lost.png': 2, 'last.png': 1}, calls
    assert member.request.get(api + '/pulls').json()['pulls'] == []
    editor.get_by_role('button', name='移除 broken.png').click()
    submit.click()
    expect(editor.locator('#review .pr-state')).to_have_text('待审核')
    pull = member.request.get(api + '/pulls/1').json()
    assert [p['name'] for p in pull['photos']] == [n for n in names if n != 'broken.png']
    for photo_row in pull['photos']:
        original = member.request.get(api + '/media', params={'ref': pull['head'], 'id': photo_row['id'], 'size': 'original'})
        assert original.ok and original.body() == originals[photo_row['name']]['buffer']
    assert calls['done.png'] == calls['last.png'] == 1
    assert member.request.get(api).json()['stats']['photos'] == 0
    assert editor.evaluate('document.documentElement.scrollWidth <= innerWidth')
    editor.unroute('**/pulls/uploads?*', route_upload)
