"""通过操作者的飞书 CLI 读取完整成员归属，以 UTF-8 JSON 写到标准输出。"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


def cli_binary():
    configured = os.environ.get("FEISHU_CLI_BIN")
    if configured:
        return configured
    if os.name == "nt":
        app_data = Path(os.environ["APPDATA"])
        binary = app_data / "npm/node_modules/@larksuite/cli/bin/lark-cli.exe"
        if binary.is_file():
            return str(binary)
    return shutil.which("lark-cli") or "lark-cli"


def api(path, params=None, identity="bot"):
    args = [cli_binary(), "api", "GET", "/open-apis/" + path, "--as", identity]
    if params:
        args.extend(["--params", json.dumps(params, ensure_ascii=False)])
    response = subprocess.run(args, capture_output=True, encoding="utf-8", timeout=40)
    if response.returncode:
        raise RuntimeError("飞书 CLI 未能读取 " + path + "，请检查当前应用的通讯录读取权限。")
    result = json.loads(response.stdout)
    if result.get("ok") is False or result.get("code", 0) != 0:
        raise RuntimeError("飞书读取失败，已停止生成名单。")
    return result["data"]


def pages(path, **params):
    seen = set()
    while True:
        page = api(path, dict(params, page_size=50))
        yield from page["items"]
        if not page.get("has_more"):
            return
        token = page.get("page_token")
        if not token or token in seen:
            raise RuntimeError("飞书通讯录分页不完整。")
        seen.add(token)
        params["page_token"] = token


def directory():
    tenant = api("authen/v1/user_info", identity="user")["tenant_key"]
    departments = {"0": ""}
    for row in pages("contact/v3/departments/0/children", fetch_child=True):
        if not row.get("status", {}).get("is_deleted"):
            departments[row["open_department_id"]] = row["name"]
    if len(departments) == 1:
        raise RuntimeError("当前 CLI 未读到任何可见部门。")
    members = {}
    for dept_id, dept_name in departments.items():
        for row in pages("contact/v3/users/find_by_department", department_id=dept_id,
                         department_id_type="open_department_id"):
            if row.get("status", {}).get("is_resigned"):
                continue
            key = row["union_id"]
            member = members.setdefault(key, {"union_id": key, "open_id": row["open_id"],
                                              "name": row["name"], "departments": []})
            if dept_name and dept_name not in member["departments"]:
                member["departments"].append(dept_name)
    if not tenant or not members:
        raise RuntimeError("飞书未返回租户或成员。")
    return {"tenant_key": tenant, "complete": True, "members": list(members.values())}


if __name__ == "__main__":
    sys.stdout.buffer.write(json.dumps(directory(), ensure_ascii=False).encode("utf-8"))
