"""用工位上的 VS Code 编辑所选提交中的一个源文件，结果返回网页供用户提交。"""
import json
from pathlib import Path
import re
import shutil
import subprocess

from toolchain import select_profile, source_objects, within

def code_cli(config):
    path = config.get('vscode') or shutil.which('code')
    return str(path) if path and Path(path).is_file() else None

def edit_file(config, job):
    cli = code_cli(config)
    if not cli:
        raise ValueError('本工位找不到 VS Code，请在工位配置中设置 vscode。')
    select_profile(config,job)
    source, path = job['source'], job['path']
    if not re.fullmatch(r'[^\x00-\x1f\\:]+\.(?:c|h|cpp|hpp)',path,re.I) or any(p in ('.','..','') for p in path.split('/')):
        raise ValueError('请选择有效的 C 或 C++ 源文件。')
    objects = source_objects(config,source,job['id'])
    spec = source['oid']+':'+source['directory']+'/'+path
    flags = getattr(subprocess,'CREATE_NO_WINDOW',0)
    size = int(subprocess.check_output(['git','-C',str(objects),'cat-file','-s',spec],creationflags=flags))
    if size>160_000:
        raise ValueError('该文件过大，请使用网页编辑器。')
    data = subprocess.check_output(['git','-C',str(objects),'cat-file','blob',spec],creationflags=flags)
    data.decode('utf-8')
    directory = within(Path(config['workdir']).resolve(),job['id'])
    directory.mkdir(parents=True,exist_ok=False)
    # 给命令行传固定文件名，保留语言后缀，仓库中的目录和名称不会解释为桌面命令。
    target = directory/('source'+Path(path).suffix.lower())
    target.write_bytes(data)
    subprocess.run([cli,'--wait',str(target)],check=True,creationflags=flags)
    if target.stat().st_size>160_000:
        raise ValueError('编辑后的文件过大，已保存在工位目录。')
    text = target.read_bytes().decode('utf-8')
    if len(json.dumps(text))>280_000:
        raise ValueError('编辑后的文本超过工位传输上限，已保存在工位目录。')
    return {'path':path,'text':text,'changed':text.encode('utf-8')!=data}
