"""End-to-end browser verification of the 5-tab file-submission Homework system."""
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
import os
import re
import sqlite3
import subprocess
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
NODE_BIN = r'C:\Program Files\nodejs\node.exe' if os.name == 'nt' and Path(r'C:\Program Files\nodejs\node.exe').exists() else 'node'

# Minimal valid 1x1 transparent PNG bytes
TINY_PNG = bytes([
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
    0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
    0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
])


@contextmanager
def homework_server():
    with TemporaryDirectory(prefix='gitpolar-homework-e2e-') as tmp_dir:
        env = os.environ.copy()
        env.update({
            'NODE_ENV': 'test',
            'AUTH_PROVIDER': 'local',
            'HOST': '127.0.0.1',
            'PORT': '0',
            'DATA_DIR': tmp_dir,
            'WORKSPACE_NAME': 'polar-lab',
            'APP_ORIGIN_ALIASES': '',
            'FEISHU_APP_ID': '',
            'FEISHU_APP_SECRET': '',
            'GITHUB_CLIENT_ID': '',
            'GITHUB_CLIENT_SECRET': '',
        })
        launcher = r"""
import { server } from './server.mjs';
server.once('listening', () => {
  const { port } = server.address();
  process.stdout.write(`http://127.0.0.1:${port}\n`);
});
process.stdin.resume();
process.stdin.on('end', () => process.kill(process.pid, 'SIGTERM'));
"""
        proc = subprocess.Popen(
            [NODE_BIN, '--input-type=module', '-e', launcher],
            cwd=ROOT,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding='utf-8',
        )
        try:
            origin = ''
            for _ in range(20):
                line = proc.stdout.readline().strip()
                if not line:
                    break
                if re.fullmatch(r'http://127\.0\.0\.1:\d+', line):
                    origin = line
                    break
            assert origin, f'server failed to start: {proc.stderr.read()}'
            yield origin, Path(tmp_dir)
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


def login_api(ctx, origin, username, password):
    r = ctx.request.post(f'{origin}/api/login', data={'username': username, 'password': password}, headers={'Origin': origin})
    assert r.ok, f'login failed for {username}: {r.status} {r.text()}'


def main():
    with homework_server() as (origin, data_dir):
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            errors = []

            def watch(page):
                page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
                page.on('console', lambda m: errors.append(f'console.{m.type}: {m.text}') if m.type == 'error' else None)

            # Bootstrap users
            setup_ctx = browser.new_context()
            r = setup_ctx.request.post(
                f'{origin}/api/setup',
                data={'username': 'admin', 'name': '总管理员', 'password': 'e2e-password-123'},
                headers={'Origin': origin},
            )
            assert r.status == 201
            ids = {}
            for uname, name, role in [
                ('ctrllead', '电控组长', 'writer'),
                ('alice', '电控小王', 'reader'),
                ('grader1', '电控批改学长', 'writer'),
            ]:
                ur = setup_ctx.request.post(
                    f'{origin}/api/users',
                    data={'username': uname, 'name': name, 'role': role, 'password': 'e2e-password-123'},
                    headers={'Origin': origin},
                )
                assert ur.status == 201
                ids[uname] = ur.json()['user']['id']
            setup_ctx.close()

            con = sqlite3.connect(data_dir / 'gitpolar.sqlite')
            con.execute("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('embedded', '电控组')")
            con.execute("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('mechanical', '机械组')")
            con.execute("INSERT OR REPLACE INTO org_team_leaders(team_id, user_id, created_at) VALUES('embedded', ?, datetime('now'))", (ids['ctrllead'],))
            for u in ('ctrllead', 'alice', 'grader1'):
                con.execute("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, datetime('now'))", (ids[u],))
            con.commit()
            con.close()

            # 0. Admin verifies strict per-group isolation across Publish / Approval / Grading / Stats
            admin_ctx = browser.new_context()
            login_api(admin_ctx, origin, 'admin', 'e2e-password-123')
            admin_page = admin_ctx.new_page()
            watch(admin_page)
            admin_page.goto(f'{origin}/homework/#/publish')
            admin_page.get_by_role('button', name='新建作业').click()
            admin_page.locator('#hw-create-form input[name="title"]').fill('机械独立作业测试')
            admin_page.locator('#hw-create-form select[name="track"]').select_option('mechanical')
            expect(admin_page.locator('#hw-create-form select[name="teamId"]')).to_have_value('mechanical')
            admin_page.locator('#hw-create-submit').click()
            expect(admin_page.get_by_text('机械独立作业测试')).to_be_visible()

            # Switching to 电控组 (empty) must NOT leak 机械组 homework and must pre-select 电控组 on create!
            admin_page.locator('[data-pub-group="embedded"]').click()
            expect(admin_page.get_by_text('电控组暂无已创建的作业')).to_be_visible()
            assert admin_page.locator('[data-switch-pub]').count() == 0, 'empty embedded group must not show mechanical homeworks'
            admin_page.get_by_role('button', name='新建电控组作业').click()
            expect(admin_page.locator('#hw-create-form select[name="track"]')).to_have_value('embedded')
            expect(admin_page.locator('#hw-create-form select[name="teamId"]')).to_have_value('embedded')
            # Custom member targeting in Create Modal
            admin_page.locator('#hw-create-form select[name="targetMode"]').select_option('selected')
            expect(admin_page.locator('#hw-create-form [data-target-picker-box]')).to_be_visible()
            admin_page.locator(f'#hw-create-form [data-tp-user="{ids["alice"]}"]').check()
            expect(admin_page.locator('#hw-create-form [data-tp-count]')).to_contain_text('已选 1 /')
            admin_page.locator('[data-modal-cancel]').click()
            admin_ctx.close()

            # 1. Leader opens /homework/, verifies NO "初始模板" & NO online quiz types, creates & publishes a homework
            lead_ctx = browser.new_context()
            login_api(lead_ctx, origin, 'ctrllead', 'e2e-password-123')
            lead_page = lead_ctx.new_page()
            watch(lead_page)
            lead_page.goto(f'{origin}/homework/')
            for tab_name in ['作业', '发布', '审批', '批改', '统计']:
                expect(lead_page.get_by_role('tab', name=re.compile(tab_name))).to_be_visible()

            lead_page.get_by_role('button', name='发布作业').click()
            assert lead_page.locator('#hw-create-form [name="template"]').count() == 0, 'template selector must be removed'
            assert lead_page.locator('#hw-create-form').get_by_text('初始模板').count() == 0, '初始模板 label must be removed'
            lead_page.locator('#hw-create-form input[name="title"]').fill('电控E2E作业：源码与实测文件提交')
            lead_page.locator('#hw-create-form input[name="publishNow"]').check()
            lead_page.locator('#hw-create-submit').click()
            expect(lead_page.get_by_text('作业配置与发布控制')).to_be_visible()
            expect(lead_page.get_by_text('文件交付项配置')).to_be_visible()

            # Verify deliverable editor has NO quiz type selector and NO file size limit input
            lead_page.locator('#hw-add-question').click()
            expect(lead_page.get_by_text('添加文件交付项')).to_be_visible()
            assert lead_page.locator('#hw-q-form [name="type"]').count() == 0, 'online question type selector must be removed'
            assert lead_page.locator('#hw-q-form [name="maxFileMb"]').count() == 0, 'file size limit input must be removed'
            lead_page.locator('[data-modal-cancel]').click()

            # 2. Student (alice) opens /homework/, uploads PNG + MP4 + SW (.sldprt) + C (.c) + Python (.py) & previews code
            stu_ctx = browser.new_context()
            login_api(stu_ctx, origin, 'alice', 'e2e-password-123')
            stu_page = stu_ctx.new_page()
            watch(stu_page)
            stu_page.goto(f'{origin}/homework/')
            expect(stu_page.get_by_text('电控E2E作业：源码与实测文件提交')).to_be_visible()
            assert stu_page.locator('.hw-nav-tab').count() == 0, 'regular student should not see management tabs before dispatch'

            stu_page.get_by_role('button', name='去提交作业').click()
            expect(stu_page.get_by_text('作业文件提交')).to_be_visible()
            stu_page.locator('#hw-file-input').set_input_files([
                {'name': 'pid.c', 'mimeType': 'text/plain', 'buffer': b'float pid_step(float err){ return err * 0.5f; }\n'},
                {'name': 'sim.py', 'mimeType': 'text/plain', 'buffer': b'def run():\n    return 42\n'},
                {'name': 'arm.sldprt', 'mimeType': 'application/octet-stream', 'buffer': b'SOLIDWORKS_PART_BYTES'},
                {'name': 'wave.png', 'mimeType': 'image/png', 'buffer': TINY_PNG},
                {'name': 'demo.mp4', 'mimeType': 'video/mp4', 'buffer': b'00000018ftypmp42'},
            ])
            for fname in ['pid.c', 'sim.py', 'arm.sldprt', 'wave.png', 'demo.mp4']:
                expect(stu_page.get_by_text(fname)).to_be_visible()
            expect(stu_page.locator('img.hw-file-thumb')).to_be_visible()
            expect(stu_page.locator('video.hw-file-video')).to_be_visible()

            # Online code preview modal works
            stu_page.locator('[data-preview-text][data-preview-name="pid.c"]').click()
            expect(stu_page.locator('.hw-code-preview')).to_contain_text('pid_step')
            stu_page.locator('[data-modal-cancel]').click()

            stu_page.locator('#hw-file-note').fill('已上传 C 源码、Python 脚本、SW 零件、波形截图与视频')
            stu_page.locator('#hw-submit-btn').click()
            stu_page.locator('[data-modal-ok]').click()
            expect(stu_page.get_by_text('当前等待组长审批')).to_be_visible()

            # 3. Leader approves in 「审批」 tab and dispatches grading task to grader1 in 「批改」 tab
            lead_page.get_by_role('tab', name=re.compile('审批')).click()
            expect(lead_page.get_by_text('电控小王')).to_be_visible()
            expect(lead_page.get_by_text('5 个文件')).to_be_visible()
            lead_page.get_by_role('button', name='审批通过').click()
            expect(lead_page.get_by_text('前往批改派发任务')).to_be_visible()

            lead_page.get_by_role('button', name='前往批改派发任务').click()
            lead_page.locator('#hw-dispatch-btn').click()
            lead_page.locator('#hw-disp-assignee').select_option(str(ids['grader1']))
            lead_page.locator('#hw-disp-submit').click()
            expect(lead_page.get_by_text('电控批改学长')).to_be_visible()

            # 4. Grader opens /homework/, unlocks 「批改」 tab ONLY, sees files & previews, grades submission!
            gr_ctx = browser.new_context()
            login_api(gr_ctx, origin, 'grader1', 'e2e-password-123')
            gr_page = gr_ctx.new_page()
            watch(gr_page)
            gr_page.goto(f'{origin}/homework/')
            expect(gr_page.get_by_role('tab', name=re.compile('批改'))).to_be_visible()
            assert gr_page.get_by_role('tab', name=re.compile('发布')).count() == 0
            assert gr_page.get_by_role('tab', name=re.compile('审批')).count() == 0
            assert gr_page.get_by_role('tab', name=re.compile('统计')).count() == 0

            gr_page.get_by_role('tab', name=re.compile('批改')).click()
            gr_page.get_by_role('button', name='进入批改工作台').click()
            for fname in ['pid.c', 'sim.py', 'arm.sldprt', 'wave.png', 'demo.mp4']:
                expect(gr_page.get_by_text(fname)).to_be_visible()
            expect(gr_page.locator('img.hw-file-thumb')).to_be_visible()
            gr_page.locator('[data-gt-score]').first.fill('92')
            gr_page.locator('[data-gt-note]').first.fill('文件齐全，参数整定到位')
            gr_page.locator('#hw-gt-save-all').click()
            expect(gr_page.get_by_text('已完成')).to_be_visible()

            # 5. Leader checks 「统计」 tab and sees score 92 and missing member grader1
            lead_page.get_by_role('tab', name=re.compile('统计')).click()
            expect(lead_page.get_by_text('组别作业统计总览')).to_be_visible()
            expect(lead_page.get_by_text('电控小王')).to_be_visible()
            expect(lead_page.get_by_text('92')).to_be_visible()
            lead_page.locator('[data-stats-filter="missing"]').click()
            expect(lead_page.get_by_text('电控批改学长')).to_be_visible()

            # 6. Student sees graded score 92 and feedback!
            stu_page.reload()
            expect(stu_page.get_by_text('批改已完成')).to_be_visible()
            expect(stu_page.get_by_text('92 / 100')).to_be_visible()

            assert not errors, f'Browser errors detected: {errors}'
            browser.close()
            print('HOMEWORK_E2E_OK')


if __name__ == '__main__':
    main()
