"""End-to-end browser verification of the two-stage online exam system."""
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
import os
import re
import subprocess
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
NODE_BIN = r'C:\Program Files\nodejs\node.exe' if os.name == 'nt' and Path(r'C:\Program Files\nodejs\node.exe').exists() else 'node'


@contextmanager
def exam_server():
    with TemporaryDirectory(prefix='gitpolar-exams-e2e-') as tmp_dir:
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
            yield origin
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


def run():
    with exam_server() as origin, TemporaryDirectory(prefix='exam-upload-files-') as upload_dir, sync_playwright() as p:
        folder = Path(upload_dir)
        browser = p.chromium.launch()
        admin_ctx = browser.new_context(viewport={'width': 1440, 'height': 920})
        alice_ctx = browser.new_context(viewport={'width': 1440, 'height': 920})
        bob_ctx = browser.new_context(viewport={'width': 1440, 'height': 920})
        headers = {'Origin': origin}
        pw = 'exams-e2e-password'

        assert admin_ctx.request.post(origin + '/api/setup', headers=headers, data={'username': 'admin', 'name': '管理员', 'password': pw}).ok
        for uname, name in [('alice', '切屏考生'), ('bob', '正常考生')]:
            assert admin_ctx.request.post(origin + '/api/users', headers=headers, data={'username': uname, 'name': name, 'role': 'reader', 'password': pw}).ok
        assert alice_ctx.request.post(origin + '/api/login', headers=headers, data={'username': 'alice', 'password': pw}).ok
        assert bob_ctx.request.post(origin + '/api/login', headers=headers, data={'username': 'bob', 'password': pw}).ok

        # Create a full two-stage exam via import API
        imp = admin_ctx.request.post(origin + '/api/exams/import', headers=headers, data={
            'title': '电控组全流程 E2E 测试卷',
            'description': '笔试切屏结束 + 实机可切屏交 C / Py / SW 文件',
            'track': 'embedded',
            'status': 'published',
            'writtenDurationMin': 30,
            'hasPractical': True,
            'practicalDurationMin': 60,
            'maxViolations': 1,
            'questions': [
                {
                    'section': 'written',
                    'type': 'single_choice',
                    'title': 'STM32 主频常识',
                    'prompt': '以下哪种总线最常用于 RoboMaster 电机通信？',
                    'points': 20,
                    'config': {
                        'options': [
                            {'id': 'A', 'text': 'I2C'},
                            {'id': 'B', 'text': 'CAN'},
                            {'id': 'C', 'text': 'PS/2'},
                        ],
                        'correctAnswer': 'B',
                    },
                },
                {
                    'section': 'written',
                    'type': 'code',
                    'title': 'C 语言：两数相加',
                    'prompt': '读入两个整数 a b，输出 a+b。',
                    'points': 30,
                    'config': {
                        'allowedLanguages': ['c', 'python'],
                        'starterCode': {
                            'c': '#include <stdio.h>\nint main(void) {\n    int a, b;\n    if (scanf("%d %d", &a, &b) == 2) printf("%d\\n", a + b);\n    return 0;\n}\n',
                            'python': 'a, b = map(int, input().split())\nprint(a + b)\n',
                        },
                        'testCases': [
                            {'label': '样例', 'input': '3 4\n', 'expectedOutput': '7\n', 'score': 15, 'hidden': False},
                            {'label': '隐藏', 'input': '100 23\n', 'expectedOutput': '123\n', 'score': 15, 'hidden': True},
                        ],
                    },
                },
                {
                    'section': 'practical',
                    'type': 'file_upload',
                    'title': '实机文件上传（C / Python / SW）',
                    'prompt': '请上传本地完成的 .c、.py、.sldprt 文件。',
                    'points': 50,
                    'config': {'preset': 'all', 'maxFiles': 5, 'maxFileMb': 20},
                },
            ],
        })
        assert imp.ok, imp.text()
        exam_id = imp.json()['exam']['id']

        page_errors = []

        # 1. Alice: enter exam -> armed written phase -> trigger visibilitychange -> immediately terminated!
        alice_page = alice_ctx.new_page()
        alice_page.on('pageerror', lambda e: page_errors.append(f'alice: {e}'))
        alice_page.goto(origin + '/exams/')
        expect(alice_page.locator('#exam-app')).to_contain_text('电控组全流程 E2E 测试卷')
        expect(alice_page.locator('#exam-app')).to_contain_text('C 语言就绪')
        expect(alice_page.locator('#exam-app')).to_contain_text('Python 3 就绪')
        alice_page.get_by_role('button', name='进入考场').click()
        expect(alice_page.locator('#exam-start-now')).to_be_visible()
        alice_page.locator('#exam-start-now').click()
        # Handle fullscreen gate if headless chromium did not enter fullscreen automatically
        if alice_page.locator('#exam-enter-fs-gate').is_visible():
            alice_page.evaluate("""() => {
              Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => document.documentElement });
              document.documentElement.requestFullscreen = () => Promise.resolve();
            }""")
            alice_page.locator('#exam-enter-fs-gate').click()
        expect(alice_page.locator('#exam-app')).to_contain_text('笔试防切屏监控已开启')
        # Wait past the 450ms settle grace so the guard is strictly armed
        alice_page.wait_for_timeout(700)
        # Select B then simulate tab switch (document.hidden = true + visibilitychange)
        alice_page.locator('input[value="B"]').check()
        alice_page.evaluate("""() => {
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
          document.dispatchEvent(new Event('visibilitychange'));
        }""")
        expect(alice_page.locator('#exam-app')).to_contain_text('考试已因切屏违纪强制结束并自动交卷', timeout=10000)

        # 2. Bob: full clean flow (choice -> Monaco C compile & judge -> finish written -> practical allows blur -> upload .c/.py/.sldprt -> final submit)
        bob_page = bob_ctx.new_page()
        bob_page.on('pageerror', lambda e: page_errors.append(f'bob: {e}'))
        bob_page.goto(origin + '/exams/')
        bob_page.get_by_role('button', name='进入考场').click()
        bob_page.locator('#exam-start-now').click()
        if bob_page.locator('#exam-enter-fs-gate').is_visible():
            bob_page.evaluate("""() => {
              Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => document.documentElement });
              document.documentElement.requestFullscreen = () => Promise.resolve();
            }""")
            bob_page.locator('#exam-enter-fs-gate').click()

        bob_page.locator('input[value="B"]').check()
        bob_page.locator('#exam-next-q').click()
        # Verify Monaco editor mounts and compiles/judges C starter code -> AC (2/2)
        expect(bob_page.locator('#exam-monaco-host .monaco-editor')).to_be_visible(timeout=15000)
        bob_page.locator('#exam-code-run').click()
        expect(bob_page.locator('#exam-code-output-box')).to_contain_text('运行成功', timeout=15000)
        expect(bob_page.locator('#exam-code-output-box')).to_contain_text('7')
        bob_page.locator('#exam-code-judge').click()
        expect(bob_page.locator('#exam-code-output-box')).to_contain_text('全部通过 (AC)', timeout=15000)

        # Finish Written -> Freeze Written -> Enter Practical
        bob_page.locator('#exam-finish-written').click()
        expect(bob_page.locator('#exam-modal-root')).to_contain_text('笔试所有题目答案与代码将立即永久冻结')
        bob_page.locator('[data-modal-ok]').click()
        expect(bob_page.locator('#exam-app')).to_contain_text('当前已进入实机阶段（考试尚未交卷）', timeout=10000)

        # Simulate switching window during Practical -> must NOT terminate!
        bob_page.evaluate("() => window.dispatchEvent(new Event('blur'))")
        bob_page.wait_for_timeout(400)
        expect(bob_page.locator('#exam-app')).to_contain_text('当前已进入实机阶段（考试尚未交卷）')

        # Check frozen written tab is read-only
        bob_page.locator('[data-room-tab="written"]').click()
        expect(bob_page.locator('#exam-question-stage')).to_contain_text('已冻结只读')
        expect(bob_page.locator('input[value="B"]')).to_be_disabled()
        bob_page.locator('[data-room-tab="practical"]').click()

        # Upload .c, .py, and .sldprt files in practical phase
        f_c = folder / 'pid_ctrl.c'
        f_py = folder / 'detect.py'
        f_sw = folder / 'gimbal.sldprt'
        f_c.write_text('int pid(int e){return e*2;}\n', encoding='utf-8')
        f_py.write_text('print("detect ok")\n', encoding='utf-8')
        f_sw.write_bytes(b'SOLIDWORKS_MOCK_BINARY')
        bob_page.locator('#exam-file-input').set_input_files([str(f_c), str(f_py), str(f_sw)])
        expect(bob_page.locator('.exam-file-list')).to_contain_text('pid_ctrl.c', timeout=10000)
        expect(bob_page.locator('.exam-file-list')).to_contain_text('detect.py')
        expect(bob_page.locator('.exam-file-list')).to_contain_text('gimbal.sldprt')

        # Final submit
        bob_page.locator('#exam-final-submit').click()
        bob_page.locator('[data-modal-ok]').click()
        expect(bob_page.locator('#exam-app')).to_contain_text('本场考试已完成交卷', timeout=10000)
        expect(bob_page.locator('#exam-app')).to_contain_text('50')

        # 3. Admin verifies Proctor & Grading page
        admin_page = admin_ctx.new_page()
        admin_page.on('pageerror', lambda e: page_errors.append(f'admin: {e}'))
        admin_page.goto(f'{origin}/exams/#/proctor/{exam_id}')
        expect(admin_page.locator('#exam-app')).to_contain_text('切屏考生')
        expect(admin_page.locator('#exam-app')).to_contain_text('切屏强制交卷')
        expect(admin_page.locator('#exam-app')).to_contain_text('正常考生')
        expect(admin_page.locator('#exam-app')).to_contain_text('3 个文件')

        assert not page_errors, f'Browser page errors detected: {page_errors}'
        browser.close()
        print('PASS: exams.e2e.py full browser E2E verified with zero page errors!')


if __name__ == '__main__':
    run()
