"""End-to-end browser verification of the Development Issues Summary (/dev-issues/) module."""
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

TINY_PNG = bytes([
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00,
    0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
    0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
])


@contextmanager
def dev_issues_server():
    with TemporaryDirectory(prefix='gitpolar-dev-issues-e2e-') as tmp_dir:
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
            for _ in range(25):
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


def main():
    os.environ['NO_PROXY'] = 'localhost,127.0.0.1,::1'
    cdp_url = os.environ.get('CDP_URL', '').strip()
    with dev_issues_server() as (origin, data_dir):
        png_file = data_dir / 'wave_capture.png'
        png_file.write_bytes(TINY_PNG)

        with sync_playwright() as p:
            own_browser = not bool(cdp_url)
            browser = p.chromium.launch(headless=True) if own_browser else p.chromium.connect_over_cdp(cdp_url)
            ctx = browser.new_context() if own_browser else (browser.contexts[0] if browser.contexts else browser.new_context())
            page = ctx.new_page()
            errors = []
            page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
            page.on('console', lambda m: errors.append(f'console.{m.type}: {m.text}') if m.type == 'error' else None)

            try:
                # 1. Bootstrap users via fetch inside page origin context
                page.goto(f'{origin}/login/')
                page.evaluate("""async (origin) => {
                  const post = (url, body) => fetch(origin + url, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json', Origin: origin },
                    body: JSON.stringify(body),
                  });
                  await post('/api/setup', { username: 'admin', name: '总管理员', password: 'e2e-password-123' });
                  await post('/api/users', { username: 'alice', name: '电控小胡', role: 'reader', password: 'e2e-password-123' });
                  await post('/api/logout', {});
                  await post('/api/login', { username: 'alice', password: 'e2e-password-123' });
                }""", origin)

                # Assign alice to 电控组
                conn = sqlite3.connect(data_dir / 'gitpolar.sqlite')
                try:
                    alice_id = conn.execute("SELECT id FROM users WHERE username='alice'").fetchone()[0]
                    conn.execute("INSERT OR IGNORE INTO pc_teams(id, name) VALUES('embedded', '电控组')")
                    conn.execute("INSERT OR IGNORE INTO org_team_members(team_id, user_id, created_at) VALUES('embedded', ?, '2026-12-13T00:00:00Z')", (alice_id,))
                    conn.commit()
                finally:
                    conn.close()

                # 2. Open /dev-issues/ and verify navigation tab + UnderlineNav + empty state
                page.goto(f'{origin}/dev-issues/')
                expect(page.locator('.gp-workspace-tabs a[href="/dev-issues/"]')).to_have_attribute('aria-current', 'page')
                expect(page.locator('.di-page-head h1')).to_contain_text('开发问题汇总')
                expect(page.locator('.di-nav-tabs .di-nav-tab[data-kind="all"]')).to_have_attribute('aria-selected', 'true')

                # 3. Open modal to create an unresolved 电控组 problem with screenshot & reference
                page.locator('[data-open-create]').first.click()
                expect(page.locator('#di-form-dialog')).to_be_visible()
                expect(page.locator('input[name="groupName"][value="电控组"]')).to_be_checked()

                # Click preset type pill
                page.locator('[data-pick-preset="CAN / 串口 / 裁判系统通信"]').click()
                expect(page.locator('#di-f-type')).to_have_value('CAN / 串口 / 裁判系统通信')

                page.locator('#di-f-title').fill('C板与达妙电机联调偶发丢帧')
                page.locator('#di-f-detail').fill('控制频率 1kHz 时 CAN1 连续运行出现错误帧计数增加。')
                page.locator('#di-form-dialog [data-file-input="problem"]').set_input_files(str(png_file))
                expect(page.locator('#di-form-dialog .di-upload-card:not(.is-uploading)')).to_have_count(1)

                page.locator('#di-form-dialog [data-ref-title]').first.fill('RM0440 FDCAN 手册')
                page.locator('#di-form-dialog [data-ref-url]').first.fill('https://www.st.com/')

                page.locator('#di-modal-submit').click()

                # 4. Redirected to detail page #issue/1
                expect(page.locator('.di-detail-title')).to_contain_text('C板与达妙电机联调偶发丢帧')
                expect(page.locator('.di-detail-meta .di-badge.state-unresolved')).to_contain_text('未解决')
                expect(page.locator('.di-gallery-item')).to_have_count(1)

                # Test lightbox open & close
                page.locator('[data-open-detail-lb="problem"]').first.click()
                expect(page.locator('#di-lightbox')).to_be_visible()
                page.locator('[data-lb-close]').click()

                # 5. Post a comment and one-click adopt as solution
                page.locator('#di-comment-body').fill('检查发现分电板终端电阻焊了 3 颗 120Ω，拆掉中间 1 颗后恢复 60Ω，丢帧彻底消失。')
                page.locator('#di-comment-submit').click()
                expect(page.locator('[data-comment-id]')).to_have_count(1)

                page.locator('[data-adopt-comment]').click()
                expect(page.locator('.di-detail-meta .di-badge.state-resolved')).to_contain_text('已解决')
                expect(page.locator('#sec-solution-heading')).to_contain_text('怎么解决的')

                # 6. Return to list view, test UnderlineNav group counter & table view toggle
                page.locator('.di-breadcrumb a').click()
                expect(page.locator('[data-group-counter="电控组"]')).to_have_text('1')
                expect(page.locator('.di-row')).to_have_count(1)

                page.locator('[data-set-view="table"]').click()
                expect(page.locator('.di-table tbody tr')).to_have_count(1)

                assert not errors, f'Browser console/page errors detected: {errors}'
                print('E2E OK: /dev-issues/ UI flow passed with 0 console/CSP errors!')
            finally:
                try:
                    page.evaluate("""async (origin) => {
                      await fetch(origin + '/api/logout', { method: 'POST', credentials: 'same-origin', headers: { Origin: origin } });
                    }""", origin)
                except Exception:
                    pass
                page.close()
                if own_browser:
                    ctx.close()
                    browser.close()


if __name__ == '__main__':
    main()
