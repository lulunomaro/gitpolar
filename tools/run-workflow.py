"""Run a Gitpolar shell workflow against an immutable Git archive on an isolated Linux worker."""
import json, os, re, shutil, subprocess, sys, tempfile
from pathlib import Path


def check(condition, message):
    if not condition:
        raise ValueError(message)


def task_limit():
    # Linux counts every thread of the service account against RLIMIT_NPROC.
    tasks = 0
    for proc in Path('/proc').iterdir():
        try:
            if proc.name.isdecimal() and proc.stat().st_uid == os.getuid():
                tasks += len(list((proc / 'task').iterdir()))
        except (FileNotFoundError, PermissionError):
            continue
    return tasks + 64


def run():
    import yaml
    job = json.load(sys.stdin)
    doc = yaml.safe_load(job['yaml']) or {}
    check(isinstance(doc, dict), '工作流必须是 YAML 映射。')
    triggers = doc.get('on', doc.get(True))
    if isinstance(triggers, str): triggers = [triggers]
    check(isinstance(triggers, (dict, list)), '工作流缺少 on 触发条件。')
    event = job['event']
    if event not in triggers: return 'skipped'
    filters = (triggers.get(event) or {}) if isinstance(triggers, dict) else {}
    check(isinstance(filters,dict) and not set(filters)-{'branches'}, '事件筛选仅支持 branches。')
    patterns = filters.get('branches')
    if patterns:
        import fnmatch
        check(isinstance(patterns,list) and all(isinstance(p,str) and not p.startswith('!') for p in patterns), '请使用正向匹配的分支模式。')
        if not any(fnmatch.fnmatchcase(job.get('baseBranch') or job['branch'],p) for p in patterns): return 'skipped'
    check(not set(doc)-{'name','on',True,'jobs','permissions'}, '不支持此工作流顶层设置。')
    jobs = doc.get('jobs', {})
    check(isinstance(jobs,dict) and 0<len(jobs)<=12, '工作流应包含 1 至 12 个任务。')
    done=set()
    with tempfile.TemporaryDirectory(prefix='gitpolar-ci-') as temporary:
        archive=Path(temporary)/'source.tar'
        # Limit archive generation as well as commands inside the sandbox.
        subprocess.run(['prlimit','--fsize=134217728','--','git','--git-dir='+job['bare'],'archive','--format=tar','-o',str(archive),job['oid']],check=True,timeout=60)
        while len(done)<len(jobs):
            advanced=False
            for name, spec in jobs.items():
                if name in done: continue
                check(isinstance(spec,dict) and not set(spec)-{'name','runs-on','steps','needs'}, '以下任务使用了不支持的设置：'+str(name))
                needs=spec.get('needs',[])
                if isinstance(needs,str): needs=[needs]
                if not all(n in done for n in needs): continue
                check(spec.get('runs-on') in ('gitpolar','self-hosted','ubuntu-latest'), '使用此 Linux 执行端时，请将 runs-on 设为 gitpolar。')
                steps=spec.get('steps');check(isinstance(steps,list) and 0<len(steps)<=100,'每个任务应包含 1 至 100 个步骤。')
                commands = ['set -eu', 'cd /work', 'tar -xf /source.tar']
                for step in steps:
                    check(isinstance(step,dict) and not set(step)-{'name','uses','run','shell'},'不支持此步骤设置。')
                    if 'uses' in step:
                        check(re.fullmatch(r'actions/checkout@v[23456]',str(step['uses'])) and 'run' not in step,'此 Linux 执行端支持 actions/checkout 和 Shell 步骤。')
                        continue
                    script=step.get('run');check(isinstance(script,str) and '${{' not in script,'Shell 脚本不能包含 GitHub 表达式插值。')
                    shell=step.get('shell','bash');check(shell in ('bash','sh'),'支持的 Shell 为 bash 和 sh。')
                    import shlex
                    commands.extend(['printf "%s\\n" '+shlex.quote(str(step.get('name','运行步骤'))),shell+(' -eo pipefail -c ' if shell=='bash' else ' -e -c ')+shlex.quote(script)])
                print('任务：'+str(name),flush=True)
                instance_binary=Path('/opt/gitpolar/runtime/bin/bwrap')
                sandbox=str(instance_binary) if instance_binary.is_file() else 'bwrap'
                args=['prlimit','--as=1610612736','--cpu=75','--fsize=67108864','--nofile=256','--nproc='+str(task_limit()),'--',sandbox,'--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session','--clearenv','--setenv','HOME','/tmp','--setenv','PATH','/usr/bin:/bin','--setenv','GITHUB_WORKSPACE','/work','--setenv','GITHUB_SHA',job['oid'],'--setenv','GITHUB_REF_NAME',job['branch'],'--ro-bind','/usr/bin','/usr/bin','--ro-bind','/usr/lib','/usr/lib','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib']
                if Path('/usr/lib64').exists(): args+=['--ro-bind','/usr/lib64','/usr/lib64','--symlink','usr/lib64','/lib64']
                args+=['--proc','/proc','--dev','/dev','--size','33554432','--tmpfs','/tmp','--size','268435456','--tmpfs','/work','--ro-bind',str(archive),'/source.tar','--chdir','/work','/bin/sh','-c','\n'.join(commands)]
                subprocess.run(args,check=True,timeout=100)
                done.add(name);advanced=True
            check(advanced,'无法解析任务依赖关系。')
    return 'success'

if __name__=='__main__':
    try: sys.exit(78 if run()=='skipped' else 0)
    except subprocess.CalledProcessError as error: print('进程退出码：'+str(error.returncode),file=sys.stderr);sys.exit(1)
    except Exception as error: print(str(error)[:1000],file=sys.stderr);sys.exit(1)
