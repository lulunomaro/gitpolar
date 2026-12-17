"""通过操作者已授权的 lark-cli 读取飞书立项/成员分工（多维表格 / 知识库 / 电子表格 / 云文档）并输出或同步至 gitpolar。"""
import argparse
import hashlib
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path


def cli_binary():
    configured = os.environ.get("FEISHU_CLI_BIN")
    if configured:
        return configured
    if os.name == "nt":
        app_data = os.environ.get("APPDATA", "")
        if app_data:
            binary = Path(app_data) / "npm/node_modules/@larksuite/cli/bin/lark-cli.exe"
            if binary.is_file():
                return str(binary)
    return shutil.which("lark-cli") or "lark-cli"


def lark_env():
    env = dict(os.environ)
    env["LARKSUITE_CLI_NO_UPDATE_NOTIFIER"] = "1"
    env["LARKSUITE_CLI_NO_SKILLS_NOTIFIER"] = "1"
    if not env.get("FEISHU_KEEP_PROXY"):
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env.pop(key, None)
    return env


def run_lark_cmd(subargs, cwd=None):
    args = [cli_binary(), *subargs]
    res = subprocess.run(
        args,
        cwd=cwd,
        env=lark_env(),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    try:
        payload = json.loads(res.stdout)
    except Exception as exc:
        raise RuntimeError(f"lark-cli 返回非 JSON：{res.stdout[:300]} {res.stderr[:300]}") from exc
    if payload.get("ok") is False or payload.get("code", 0) != 0:
        err = payload.get("error") or payload
        raise RuntimeError(f"飞书 CLI 调用失败 ({' '.join(subargs[:3])})：{json.dumps(err, ensure_ascii=False)}")
    return payload.get("data") if "data" in payload else payload


def call_lark_api(method, path, params=None, data=None, identity="user"):
    subargs = ["api", "--as", identity, method, "/open-apis/" + path.lstrip("/")]
    if params:
        subargs.extend(["--params", json.dumps(params, ensure_ascii=False)])
    if data is not None:
        subargs.extend(["--data", json.dumps(data, ensure_ascii=False)])
    return run_lark_cmd(subargs)


def parse_feishu_url(raw_url):
    parsed = urllib.parse.urlparse(raw_url.strip())
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not (
        host == "feishu.cn" or host.endswith(".feishu.cn") or host == "larksuite.com" or host.endswith(".larksuite.com")
    ):
        raise ValueError("仅支持 https://*.feishu.cn 或 https://*.larksuite.com 的飞书立项链接。")
    m = re.match(r"^/(base|wiki|docx|docs|sheets)/([A-Za-z0-9_-]{6,128})(?:/|$)", parsed.path)
    if not m:
        raise ValueError("请提供有效的飞书立项链接（支持 /base/、/wiki/、/docx/、/sheets/）。")
    kind = "docx" if m.group(1) == "docs" else m.group(1)
    token = m.group(2)
    qs = urllib.parse.parse_qs(parsed.query)
    raw_table = (qs.get("table") or [""])[0].strip()
    table_id = raw_table if re.match(r"^tbl[A-Za-z0-9_-]{3,64}$", raw_table) else ""
    raw_view = (qs.get("view") or [""])[0].strip()
    view_id = raw_view if re.match(r"^vew[A-Za-z0-9_-]{3,64}$", raw_view) else ""
    raw_sheet = (qs.get("sheet") or [""])[0].strip()
    sheet_id = raw_sheet if re.match(r"^[A-Za-z0-9_-]{1,64}$", raw_sheet) else ""
    if table_id:
        suffix = f"?table={table_id}" + (f"&view={view_id}" if view_id else "")
    elif sheet_id:
        suffix = f"?sheet={sheet_id}"
    elif view_id:
        suffix = f"?view={view_id}"
    else:
        suffix = ""
    clean_url = f"https://{host}/{m.group(1)}/{token}{suffix}"
    return kind, token, table_id or sheet_id, clean_url


def cell_text(val):
    if val is None:
        return ""
    if isinstance(val, (str, int, float, bool)):
        return str(val).strip()
    if isinstance(val, list):
        parts = []
        is_person = any(isinstance(x, dict) and ("id" in x or "name" in x) and "text" not in x for x in val)
        for x in val:
            if isinstance(x, str):
                parts.append(x)
            elif isinstance(x, dict):
                parts.append(str(x.get("text") or x.get("name") or x.get("en_name") or x.get("link") or ""))
        return ("、" if is_person else "").join(p for p in parts if p).strip()
    if isinstance(val, dict):
        if "value" in val:
            return cell_text(val["value"])
        return str(val.get("text") or val.get("name") or val.get("link") or "").strip()
    return str(val).strip()


def extract_people(val):
    out = []
    if isinstance(val, list):
        for item in val:
            out.extend(extract_people(item))
    elif isinstance(val, dict):
        if isinstance(val.get("users"), list):
            out.extend(extract_people(val["users"]))
        elif isinstance(val.get("value"), list):
            out.extend(extract_people(val["value"]))
        else:
            uid = str(val.get("id") or "").strip()
            name = str(val.get("name") or val.get("text") or "").strip()
            if uid or name:
                out.append({"id": uid, "name": name})
    elif isinstance(val, str):
        for part in re.split(r"[,，、;；/\s]+", val.strip()):
            if part:
                out.append({"id": "", "name": part})
    return out


def map_priority(raw_text):
    t = str(raw_text or "").strip().lower()
    if not t:
        return "medium"
    if re.search(r"不紧急|非紧急|不急|p3|c级|低|延后|次要|low", t):
        return "low"
    if re.search(r"p0|s级|紧急|特急|urgent|critical|最高", t):
        return "urgent"
    if re.search(r"p1|a级|高|重点|核心|high|重要", t):
        return "high"
    return "medium"


def map_status(raw_text):
    t = str(raw_text or "").strip().lower()
    if not t:
        return "open"
    if re.search(r"作废|已取消|取消|废弃|归档删除|cancelled|canceled", t):
        return "skip"
    if re.search(r"驳回|未通过|不通过|打回|已拒绝|rejected", t):
        return "rejected"
    if re.search(r"待审|待审批|审批中|审核中|立项申请|待立项|pending[\s_-]*review", t):
        return "pending_review"
    if re.search(
        r"未完成|未结项|待结项|待完成|未验收|待验收|进行中|研发中|推进中|执行中|开发中|测试中|联调中|延期|暂缓|已立项|立项通过|未开始|待开始|in[\s_-]*progress|open|todo|doing",
        t,
    ):
        return "open"
    if re.search(r"^(?:已结项|已完成|结项完成|已上线|已交付|已验收|完成|结项|done|completed|100%)$|已结项|已完成|已验收|已交付", t):
        return "completed"
    return "open"


def records_to_items(records, field_names, id_prefix, clean_url, primary_field=""):
    def pick(patterns):
        for pat in patterns:
            for fn in field_names:
                if re.search(pat, fn, re.I):
                    return fn
        return ""

    id_f = pick([r"^(?:立项编号|项目编号|课题编号|任务编号|立项id|项目id|编号|序号)$", r"立项编号|项目编号|课题编号|唯一编号"])
    title_f = (
        pick([
            r"^(?:立项名称|项目名称|课题名称|任务名称|立项标题|任务描述|工作内容|分工内容|事项描述|任务内容|研发项目|项目|标题|事项|名称)$",
            r"立项名称|项目名称|课题名称|任务名称|立项题目|项目标题|任务描述|事项描述|分工内容|工作内容",
        ])
        or (primary_field if primary_field and primary_field in field_names else "")
        or pick([r"名称|标题|事项|课题|项目"])
        or next((fn for fn in field_names if fn != id_f), (field_names[0] if field_names else ""))
    )
    team_f = pick([r"^(?:所属组别|负责组别|组别|车组|部门|所属部门|负责组|小组)$", r"组别|车组|部门|负责组"])
    owner_f = pick([r"^(?:项目负责人|立项负责人|负责人|立项人|主负责人|执行人)$", r"负责人|立项人|牵头人|组长"])
    member_f = pick([r"^(?:项目成员|参与成员|参与人|协助人|成员|组员|执行人员)$", r"成员|参与人|执行人|协作人"])
    start_f = pick([r"^(?:立项日期|立项时间|开始日期|开始时间|启动时间|起始日期|计划开始)$", r"立项日期|立项时间|开始|启动|起始"])
    due_f = pick([r"^(?:结项日期|结项时间|截止日期|截止时间|计划完成时间|预计完成时间|验收日期|验收时间|结束日期|ddl)$", r"结项|截止|完成时间|结束|验收|ddl"])
    prio_f = pick([r"优先级|重要程度|紧急程度|等级|级别"])
    status_f = pick([r"^(?:立项状态|项目状态|当前状态|状态|进度|阶段)$", r"状态|进度|阶段"])
    url_f = pick([r"链接|文档|详情链接|立项书|方案链接|url"])

    def desc_rank(fn):
        if "状态备注" in fn:
            return (0, fn)
        if re.search(r"完成度|评估", fn):
            return (1, fn)
        if "风险" in fn:
            return (2, fn)
        if re.search(r"简介|说明|背景|目标|内容|详情|方案|描述", fn):
            return (3, fn)
        if re.search(r"验收标准|交付物", fn):
            return (4, fn)
        if "备注" in fn:
            return (5, fn)
        if "文本" in fn:
            return (6, fn)
        return (7, fn)

    reserved = {f for f in (id_f, title_f, team_f, owner_f, member_f, start_f, due_f, prio_f, status_f, url_f) if f}
    desc_fs = sorted(
        [
            fn for fn in field_names
            if fn not in reserved and re.search(r"简介|说明|背景|目标|内容|详情|验收标准|交付物|备注|状态备注|描述|方案|风险|完成度|评估|文本", fn)
        ],
        key=desc_rank,
    )

    scope_hash = hashlib.sha256(clean_url.encode("utf-8")).hexdigest()[:10]
    items = []
    for rec in records:
        fvals = rec.get("fields") if isinstance(rec.get("fields"), dict) else {k: v for k, v in rec.items() if k != "record_id"}
        title = re.sub(r"\s+", " ", cell_text(fvals.get(title_f))).strip()
        if not title:
            continue

        raw_status = cell_text(fvals.get(status_f)) if status_f else ""
        mapped_status = map_status(raw_status) if raw_status else ""
        if mapped_status == "skip":
            continue

        desc_parts = []
        for df in desc_fs:
            txt = cell_text(fvals.get(df))
            if txt:
                label = "补充说明" if re.match(r"^文本(?:\s*\d+)?$", df) else df
                desc_parts.append(f"【{label}】{txt}")
        desc = "\n\n".join(desc_parts)

        people = []
        if owner_f:
            people.extend(extract_people(fvals.get(owner_f)))
        if member_f and member_f != owner_f:
            people.extend(extract_people(fvals.get(member_f)))
        team_text = cell_text(fvals.get(team_f)) if team_f else ""
        row_code = cell_text(fvals.get(id_f)) if id_f else ""
        rec_id = rec.get("record_id")
        if rec_id:
            ext_id = f"{id_prefix}:{rec_id}"
        else:
            key_src = f"code:{row_code}" if row_code else f"{team_text.lower()}|{title.lower()}"
            ext_id = f"{id_prefix}:{scope_hash}:{hashlib.sha256(key_src.encode('utf-8')).hexdigest()[:20]}"

        raw_prio = cell_text(fvals.get(prio_f)) if prio_f else ""
        items.append({
            "externalId": ext_id,
            "externalUrl": clean_url,
            "title": title[:160],
            "description": desc[:6000],
            "teamText": team_text,
            "assignees": people,
            "startDate": fvals.get(start_f) if start_f and fvals.get(start_f) is not None else "",
            "dueDate": fvals.get(due_f) if due_f and fvals.get(due_f) is not None else "",
            "priority": map_priority(raw_prio),
            "status": mapped_status,
        })
    return items


def fetch_bitable_via_base_cli(token, table_id, identity="user"):
    resolved_table = table_id
    if not resolved_table:
        tdata = run_lark_cmd(["base", "+table-list", "--as", identity, "--base-token", token]) or {}
        tlist = tdata.get("tables") or tdata.get("items") or []
        if not tlist:
            raise RuntimeError("该多维表格下没有任何数据表。")
        preferred = next((t for t in tlist if re.search(r"立项|项目|课题|研发|任务|分工", t.get("name") or "")), tlist[0])
        resolved_table = preferred.get("table_id") or preferred.get("id") or ""

    fdata = run_lark_cmd(["base", "+field-list", "--as", identity, "--base-token", token, "--table-id", resolved_table]) or {}
    field_objs = fdata.get("fields") or fdata.get("items") or []
    field_names = []
    primary_field = ""
    seen = set()
    for f in field_objs:
        fn = f.get("name") or f.get("field_name") or ""
        if f.get("is_primary") and fn and not primary_field:
            primary_field = fn
        if fn and fn not in seen:
            seen.add(fn)
            field_names.append(fn)

    records = []
    with tempfile.TemporaryDirectory(prefix="gp-feishu-sync-") as tmpdir:
        offset = 0
        limit = 500
        while True:
            cmd = [
                "base", "+record-list", "--as", identity,
                "--base-token", token, "--table-id", resolved_table,
                "--limit", str(limit),
            ]
            if offset > 0:
                cmd.extend(["--offset", str(offset)])
            rdata = run_lark_cmd(cmd, cwd=tmpdir) or {}
            rec_path = rdata.get("record_file")
            manifest_path = rdata.get("manifest_file")
            if not rec_path:
                ndjsons = sorted(Path(tmpdir).glob("*.ndjson"), key=lambda p: p.stat().st_mtime, reverse=True)
                rec_path = str(ndjsons[0]) if ndjsons else ""
            batch = []
            if rec_path and Path(rec_path).is_file():
                for line in Path(rec_path).read_text(encoding="utf-8").splitlines():
                    if line.strip():
                        batch.append(json.loads(line))
                try:
                    Path(rec_path).unlink(missing_ok=True)
                except OSError:
                    pass
            has_more = bool(rdata.get("has_more"))
            if manifest_path and Path(manifest_path).is_file():
                try:
                    mf = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
                    has_more = bool(mf.get("has_more"))
                    for col in (mf.get("columns") or {}).keys():
                        if col != "record_id" and col not in seen:
                            seen.add(col)
                            field_names.append(col)
                    Path(manifest_path).unlink(missing_ok=True)
                except Exception:
                    pass
            elif isinstance(rdata.get("records"), list):
                batch = rdata["records"]

            records.extend(batch)
            if not has_more or not batch:
                break
            offset += len(batch)

    return resolved_table, field_names, primary_field, records


def fetch_items_from_feishu(url, explicit_table_id="", identity="user", ndjson_file=""):
    kind, token, url_table_id, clean_url = parse_feishu_url(url)
    table_id = explicit_table_id or url_table_id

    if ndjson_file:
        records = [
            json.loads(line)
            for line in Path(ndjson_file).read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        field_names = []
        seen_fn = set()
        for r in records:
            src = r.get("fields") if isinstance(r.get("fields"), dict) else r
            for k in src.keys():
                if k != "record_id" and k not in seen_fn:
                    seen_fn.add(k)
                    field_names.append(k)
        prefix = f"bitable:{token}:{table_id}" if (kind == "base" and table_id) else f"{kind}:{token}"
        return clean_url, table_id, records_to_items(records, field_names, prefix, clean_url)

    if kind == "wiki":
        node_data = call_lark_api("GET", "wiki/v2/spaces/get_node", params={"token": token}, identity=identity) or {}
        node = node_data.get("node") or {}
        obj_type = node.get("obj_type")
        token = node.get("obj_token") or token
        if obj_type == "bitable":
            kind = "base"
        elif obj_type in ("docx", "doc"):
            kind = "docx"
        elif obj_type == "sheet":
            kind = "sheets"
        else:
            raise RuntimeError(f"暂不支持的知识库节点类型：{obj_type}")

    if kind == "base":
        try:
            resolved_table, field_names, primary_field, records = fetch_bitable_via_base_cli(token, table_id, identity)
            return (
                clean_url,
                resolved_table,
                records_to_items(records, field_names, f"bitable:{token}:{resolved_table}", clean_url, primary_field),
            )
        except Exception:
            if not table_id:
                tables = (call_lark_api("GET", f"bitable/v1/apps/{token}/tables", params={"page_size": 50}, identity=identity) or {}).get("items") or []
                if not tables:
                    raise RuntimeError("该多维表格下没有任何数据表。")
                preferred = next((t for t in tables if re.search(r"立项|项目|课题|研发|任务|分工", t.get("name") or "")), tables[0])
                table_id = preferred["table_id"]

            field_names = []
            primary_field = ""
            seen_fnames = set()
            fpage_token = ""
            seen_ftokens = set()
            while True:
                fparams = {"page_size": 100}
                if fpage_token:
                    fparams["page_token"] = fpage_token
                fpage = call_lark_api("GET", f"bitable/v1/apps/{token}/tables/{table_id}/fields", params=fparams, identity=identity) or {}
                for f in (fpage.get("items") or []):
                    fn = f.get("field_name")
                    if f.get("is_primary") and fn and not primary_field:
                        primary_field = fn
                    if fn and fn not in seen_fnames:
                        seen_fnames.add(fn)
                        field_names.append(fn)
                if not fpage.get("has_more"):
                    break
                fpage_token = fpage.get("page_token") or ""
                if not fpage_token or fpage_token in seen_ftokens:
                    break
                seen_ftokens.add(fpage_token)

            records = []
            page_token = ""
            seen = set()
            while True:
                params = {"page_size": 500, "user_id_type": "union_id"}
                if page_token:
                    params["page_token"] = page_token
                page = call_lark_api("POST", f"bitable/v1/apps/{token}/tables/{table_id}/records/search", params=params, data={}, identity=identity) or {}
                records.extend(page.get("items") or [])
                if not page.get("has_more"):
                    break
                page_token = page.get("page_token") or ""
                if not page_token or page_token in seen:
                    break
                seen.add(page_token)

            for r in records:
                for k in (r.get("fields") or {}).keys():
                    if k not in seen_fnames:
                        seen_fnames.add(k)
                        field_names.append(k)

            return clean_url, table_id, records_to_items(records, field_names, f"bitable:{token}:{table_id}", clean_url, primary_field)

    if kind == "sheets":
        meta = call_lark_api("GET", f"sheets/v3/spreadsheets/{token}/sheets/query", identity=identity) or {}
        sheets = meta.get("sheets") or []
        if not sheets:
            raise RuntimeError("该飞书电子表格中没有任何工作表。")
        if table_id:
            target = next((s for s in sheets if s.get("sheet_id") == table_id or s.get("title") == table_id), None)
            if not target:
                raise RuntimeError(f"找不到指定的工作表：{table_id}")
        else:
            target = next((s for s in sheets if re.search(r"立项|项目|任务|分工", s.get("title") or "")), sheets[0])
        sid = target["sheet_id"]
        val_resp = call_lark_api("GET", f"sheets/v2/spreadsheets/{token}/values/{sid}", params={"valueRenderOption": "ToString"}, identity=identity) or {}
        values = (val_resp.get("valueRange") or {}).get("values") or []
        if len(values) < 2:
            return clean_url, sid, []
        headers = [cell_text(h) or f"列{idx + 1}" for idx, h in enumerate(values[0])]
        row_objs = [{"fields": {headers[idx]: (row[idx] if idx < len(row) else "") for idx in range(len(headers))}} for row in values[1:]]
        return clean_url, sid, records_to_items(row_objs, headers, f"sheet:{token}:{sid}", clean_url)

    if kind == "docx":
        raw = call_lark_api("GET", f"docx/v1/documents/{token}/raw_content", identity=identity) or {}
        content = (raw.get("content") or "").strip()
        if not content:
            return clean_url, "", []
        table_lines = [ln for ln in content.splitlines() if "|" in ln or "\t" in ln]
        if len(table_lines) >= 2:
            if "\t" in table_lines[0]:
                rows = [[c.strip() for c in ln.split("\t")] for ln in table_lines if ln.strip()]
            else:
                rows = [
                    [c.strip() for c in ln.strip().strip("|").split("|")]
                    for ln in table_lines
                    if ln.strip() and not all(re.match(r"^:?-{2,}:?$", c.strip()) for c in ln.strip().strip("|").split("|"))
                ]
            if len(rows) >= 2:
                headers = [h or f"列{idx + 1}" for idx, h in enumerate(rows[0])]
                row_objs = [{"fields": {headers[idx]: (r[idx] if idx < len(r) else "") for idx in range(len(headers))}} for r in rows[1:]]
                return clean_url, "", records_to_items(row_objs, headers, f"docx:{token}", clean_url)

        items = []
        seen_ids = set()
        for line in content.splitlines():
            if line.strip().startswith("#"):
                continue
            cleaned = re.sub(r"^[\s*\-•\d.、()（）]+", "", line).strip()
            if 3 <= len(cleaned) <= 140:
                ext_id = f"docx:{token}:{hashlib.sha256(cleaned.lower().encode('utf-8')).hexdigest()[:16]}"
                if ext_id in seen_ids:
                    continue
                seen_ids.add(ext_id)
                items.append({
                    "externalId": ext_id,
                    "externalUrl": clean_url,
                    "title": cleaned,
                    "description": "同步自飞书立项文档",
                    "teamText": "",
                    "assignees": [],
                    "startDate": "",
                    "dueDate": "",
                    "priority": "medium",
                    "status": "",
                })
        return clean_url, "", items

    raise RuntimeError(f"暂不支持链接类型：{kind}")


class SameOriginRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        orig = urllib.parse.urlparse(req.full_url)
        dest = urllib.parse.urlparse(newurl)
        if (orig.scheme, orig.netloc) != (dest.scheme, dest.netloc):
            raise urllib.error.HTTPError(req.full_url, code, "禁止携带凭据跨源重定向", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def post_batch(req_url, payload, headers, ssl_ctx):
    req = urllib.request.Request(
        req_url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        SameOriginRedirectHandler(),
        urllib.request.HTTPSHandler(context=ssl_ctx),
    )
    with opener.open(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description="从飞书读取立项/成员分工安排并同步到 gitpolar 任务中心")
    parser.add_argument("url", help="飞书立项链接（/base/...、/wiki/...、/sheets/... 或 /docx/...）")
    parser.add_argument("--table-id", default="", help="可选：指定多维表格 tbl... 或工作表 ID")
    parser.add_argument("--identity", default="user", choices=["user", "bot"], help="lark-cli 调用身份")
    parser.add_argument("--from-ndjson", default="", help="可选：从已导出的 lark-cli NDJSON 文件解析")
    parser.add_argument("--api-origin", default="", help="可选：gitpolar 地址（如 https://10.24.4.208）")
    parser.add_argument("--token", default="", help="可选：gitpolar Bearer 访问令牌")
    parser.add_argument("--cookie", default="", help="可选：gitpolar 登录会话 Cookie（或通过 GITPOLAR_COOKIE 传入）")
    parser.add_argument("--ca-cert", default="", help="可选：受信 CA 证书路径（用于内网自签证书校验）")
    parser.add_argument("--insecure", action="store_true", help="显式跳过内网自签 HTTPS 证书校验")
    args = parser.parse_args()

    clean_url, table_id, items = fetch_items_from_feishu(args.url, args.table_id, args.identity, args.from_ndjson)
    if not args.api_origin:
        out = {"sourceUrl": clean_url, "tableId": table_id, "items": items}
        sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False, indent=2).encode("utf-8") + b"\n")
        return

    cookie = args.cookie or os.environ.get("GITPOLAR_COOKIE", "")
    token = args.token or os.environ.get("GITPOLAR_TOKEN", "")
    parsed_origin = urllib.parse.urlparse(args.api_origin.strip())
    if (token or cookie) and parsed_origin.scheme != "https" and parsed_origin.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("携带访问凭据时仅允许通过 HTTPS（或本机回环地址）提交至 gitpolar。")

    if args.insecure:
        ssl_ctx = ssl._create_unverified_context()
    elif args.ca_cert:
        ssl_ctx = ssl.create_default_context(cafile=args.ca_cert)
    else:
        ssl_ctx = ssl.create_default_context()

    origin_base = f"{parsed_origin.scheme}://{parsed_origin.netloc}"
    req_url = args.api_origin.rstrip("/") + "/api/tasks/feishu-projects/sync"
    headers = {"Content-Type": "application/json", "Origin": origin_base}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if cookie:
        headers["Cookie"] = cookie

    if not items:
        res = post_batch(req_url, {"sourceUrl": clean_url, "tableId": table_id, "items": []}, headers, ssl_ctx)
        sys.stdout.buffer.write(json.dumps(res, ensure_ascii=False).encode("utf-8") + b"\n")
        return

    totals = {"created": 0, "updated": 0, "unchanged": 0, "skippedCrossTeam": 0, "total": 0}
    last_res = None
    for idx in range(0, len(items), 200):
        chunk = items[idx : idx + 200]
        last_res = post_batch(req_url, {"sourceUrl": clean_url, "tableId": table_id, "items": chunk}, headers, ssl_ctx)
        for k in totals:
            totals[k] += int(last_res.get(k) or 0)

    merged = {**(last_res or {}), **totals}
    sys.stdout.buffer.write(json.dumps(merged, ensure_ascii=False).encode("utf-8") + b"\n")


if __name__ == "__main__":
    main()
