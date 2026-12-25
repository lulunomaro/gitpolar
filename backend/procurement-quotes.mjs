import { randomUUID } from 'node:crypto';
import { db, ensureColumn, now } from './store.mjs';
import { fail } from './auth.mjs';
import { itemCategory } from './procurement-categories.mjs';
import { quoteVerdict } from './procurement-quote-result.mjs';
import { isFullSiteAdmin } from './core/authz.mjs';

db.exec(`CREATE TABLE IF NOT EXISTS pc_quotes (
  id TEXT PRIMARY KEY, created_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pc_quote_lines (
  batch_id TEXT NOT NULL REFERENCES pc_quotes(id), item_id TEXT NOT NULL REFERENCES pc_items(id),
  state TEXT NOT NULL CHECK(state IN ('pending','pass','issue','returned','cancelled')),
  reason TEXT NOT NULL DEFAULT '', revision_id TEXT UNIQUE REFERENCES pc_requests(id),
  PRIMARY KEY(batch_id,item_id)
);
CREATE TABLE IF NOT EXISTS pc_item_returns (
  item_id TEXT PRIMARY KEY REFERENCES pc_items(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL REFERENCES pc_requests(id) ON DELETE CASCADE,
  revision_id TEXT UNIQUE REFERENCES pc_requests(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  source_state TEXT NOT NULL DEFAULT '',
  actor_id INTEGER NOT NULL REFERENCES users(id),
  actor_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pc_item_returns_request ON pc_item_returns(request_id,created_at);
CREATE TABLE IF NOT EXISTS pc_revision_history (
  id INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES pc_requests(id), file_id TEXT NOT NULL REFERENCES pc_files(id),
  drawing_file_id TEXT REFERENCES pc_files(id),snapshot TEXT NOT NULL,note TEXT NOT NULL,created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pc_revision_versions ON pc_revision_history(request_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS pc_current_quote ON pc_quote_lines(item_id) WHERE state<>'cancelled';
CREATE INDEX IF NOT EXISTS pc_quote_returned ON pc_quote_lines(item_id) WHERE state='returned';`);
ensureColumn('pc_item_returns', 'source_state', "TEXT NOT NULL DEFAULT ''");

export const activeLine = `NOT EXISTS (SELECT 1 FROM pc_quote_lines x WHERE x.item_id=i.id AND x.state='returned') AND NOT EXISTS (SELECT 1 FROM pc_item_returns ir WHERE ir.item_id=i.id)`;
export const quoteJoin = ` LEFT JOIN pc_quote_lines ql ON ql.item_id=i.id AND ql.state<>'cancelled' LEFT JOIN pc_requests rev ON rev.id=ql.revision_id `;
export const quoteFields = `ql.batch_id AS quoteId,ql.state AS quoteState,ql.reason AS quoteReason,rev.id AS revisionId,rev.state AS revisionState`;
export const itemReturnJoin = ` LEFT JOIN pc_item_returns ir ON ir.item_id=i.id LEFT JOIN pc_requests ret ON ret.id=ir.revision_id `;
export const itemReturnFields = `ir.reason AS returnReason,ir.source_state AS returnSourceState,ir.actor_name AS returnActorName,ir.created_at AS returnCreatedAt,ir.revision_id AS returnRevisionId,ret.state AS returnRevisionState`;
export function revisionSource(id) {
  return db.prepare(`SELECT l.reason,i.request_id AS requestId,i.name,i.file_id AS fileId,l.batch_id AS quoteId,
    p.state AS parentState,p.applicant_id AS parentApplicantId,p.team_id AS parentTeamId,p.notes AS parentNotes
    FROM pc_quote_lines l JOIN pc_items i ON i.id=l.item_id JOIN pc_requests p ON p.id=i.request_id WHERE l.revision_id=?`).get(id);
}
export function orderable(requestId) {
  const rows = db.prepare(`SELECT i.id,ql.state FROM pc_items i ${quoteJoin} WHERE i.request_id=? AND ${activeLine}`).all(requestId);
  if (!rows.length) fail(409,'本批零件均已退回，请在修订单中继续采购。');
  if (rows.some(row => ['pending','issue'].includes(row.state))) fail(409,'请先核对待报价的零件，并退回有问题的件，或撤销待报价。');
}
export function quoteWorkflow({canQuote,requestHeader,logEvent,text}) {
  function buyer(user) {
    if (!canQuote(user)) fail(403,'只有采购负责人或项管可以处理铨洲报价。');
  }
  function batch(user,id) {
    buyer(user);
    const info=db.prepare('SELECT id,created_at AS createdAt FROM pc_quotes WHERE id=?').get(id);
    if (!info) fail(404,'找不到报价批次。');
    const isAdmin = Number(Boolean(isFullSiteAdmin(user) || db.prepare('SELECT 1 FROM org_project_managers WHERE user_id=? LIMIT 1').get(user.id)));
    const canReadDraftSql = `pr.state<>'draft' OR pr.applicant_id=? OR ?=1 OR EXISTS(SELECT 1 FROM pc_effective_team_leads a WHERE a.user_id=? AND a.team_id=pr.team_id)`;
    const lines=db.prepare(`SELECT l.item_id AS id,l.state,l.reason,l.revision_id AS revisionId,r.state AS revisionState,
      i.request_id AS requestId,pr.trashed_at AS requestTrashedAt,
      CASE WHEN ${canReadDraftSql} THEN pr.notes ELSE '' END AS requestNotes,
      i.name,i.quantity,i.material,i.process,i.category,i.kind,i.threads,i.plain_holes AS plainHoles,i.spec,
      CASE WHEN l.state<>'cancelled' OR ${canReadDraftSql} THEN i.note ELSE '' END AS note,
      EXISTS(SELECT 1 FROM pc_item_returns ir WHERE ir.item_id=i.id) AS itemReturned,
      i.file_id AS fileId,f.name AS filename
      FROM pc_quote_lines l JOIN pc_items i ON i.id=l.item_id JOIN pc_requests pr ON pr.id=i.request_id JOIN pc_files f ON f.id=i.file_id
      LEFT JOIN pc_requests r ON r.id=l.revision_id WHERE l.batch_id=? ORDER BY l.rowid`)
      .all(user.id, isAdmin, user.id, user.id, isAdmin, user.id, id);
    return {...info,lines:lines.map(row=>({...row,itemReturned:Boolean(row.itemReturned),threads:JSON.parse(row.threads),plainHoles:JSON.parse(row.plainHoles),process:itemCategory(row),
      deliveryName:'GP_'+row.id+'__'+row.filename.replace(/[^.]+(?=\.[^.]+$)/,s=>s.slice(0,80))}))};
  }
  function create(user,{itemIds}) {
    buyer(user);
    if (!Array.isArray(itemIds) || !itemIds.length || itemIds.length>1000) fail(400,'请选择 1～1000 个已批准的碳板或 CNC 零件。');
    const ids=[...new Set(itemIds.map(id=>text(id,'零件 ID',64,true)))];
    const batchId=randomUUID(),at=now();
    db.prepare('INSERT INTO pc_quotes VALUES(?,?,?)').run(batchId,user.id,at);
    const line=db.prepare("INSERT INTO pc_quote_lines(batch_id,item_id,state) VALUES(?,?,'pending')");
    const item=db.prepare(`SELECT i.*,r.state AS requestState,r.request_kind AS requestKind,r.trashed_at AS requestTrashedAt,ql.batch_id AS activeBatch,
      EXISTS(SELECT 1 FROM pc_item_returns ir WHERE ir.item_id=i.id) AS itemReturned
      FROM pc_items i JOIN pc_requests r ON r.id=i.request_id ${quoteJoin} WHERE i.id=?`);
    const requests=new Set();
    for(const id of ids) {
      const row=item.get(id);
      if(!row) fail(404,'零件不存在。');
      if(row.requestTrashedAt) fail(409,'回收站中的采购单无法送报。');
      if(row.requestKind==='cnc') fail(409,'队内 CNC 加工单无需送交铨洲报价。');
      if(row.itemReturned) fail(409,'该零件已单独退回，请勿送报。');
      if(row.requestState!=='approved'||row.kind!=='machining'||!row.file_id||!['碳纤维','CNC'].includes(itemCategory(row))) fail(409,'只能送报已通过审核并附 STEP 的碳板或 CNC 零件。');
      if(row.activeBatch) fail(409,'所选零件已送报，请打开原报价批次。');
      line.run(batchId,id);requests.add(row.request_id);
    }
    for(const id of requests) logEvent(id,'quote_prepare',user,'铨洲报价批次 '+batchId,false,at);
    return batch(user,batchId);
  }
  function returnPart(user,batchId,row,reason,at) {
    const parent=requestHeader(user,row.requestId),id=randomUUID(),newItemId=randomUUID();
    const parentChannel = (parent.requestKind || 'procurement') === 'cnc' ? '' : (parent.procurementChannel || '');
    db.prepare(`INSERT INTO pc_requests(id,title,team_id,applicant_id,notes,state,procurement_channel,created_at,updated_at)
      VALUES(?,?,?,?,?,'rejected',?,?,?)`).run(id,'修订 · '+row.name,parent.teamId,parent.applicantId,'',parentChannel,at,at);
    db.prepare(`INSERT INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,drawing_file_id,threads,category,plain_holes,discipline,vendor,archive_file_id,meta,note)
      SELECT ?,?,0,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,drawing_file_id,threads,category,plain_holes,discipline,vendor,archive_file_id,meta,note FROM pc_items WHERE id=?`).run(newItemId,id,row.id);
    db.prepare('INSERT INTO pc_item_images(item_id,file_id,ordinal) SELECT ?,file_id,ordinal FROM pc_item_images WHERE item_id=? ORDER BY ordinal').run(newItemId,row.id);
    db.prepare("UPDATE pc_quote_lines SET state='returned',reason=?,revision_id=? WHERE batch_id=? AND item_id=?").run(reason,id,batchId,row.id);
    logEvent(parent.id,'quote_return',user,row.name+' · '+reason,false,at);
    logEvent(id,'quote_return',user,reason,false,at);
    const hasRemaining = db.prepare(`SELECT 1 FROM pc_items i WHERE i.request_id=? AND ${activeLine} LIMIT 1`).get(parent.id);
    const hasReceipts = db.prepare('SELECT 1 FROM pc_stock_receipts WHERE request_id=? LIMIT 1').get(parent.id);
    if (!hasRemaining && !hasReceipts) {
      db.prepare('INSERT OR IGNORE INTO pc_request_images(request_id,file_id,ordinal) SELECT ?,file_id,ordinal FROM pc_request_images WHERE request_id=? ORDER BY ordinal').run(id,parent.id);
      db.prepare(`UPDATE pc_requests
        SET trashed_at=?, trashed_by=?, trashed_by_name=?, trash_type='superseded', trash_reason='全部零件已退回并生成修订单替代', superseded_by_id=?, updated_at=?
        WHERE id=? AND trashed_at IS NULL`).run(at,user.id,user.name || user.username,id,at,parent.id);
      logEvent(parent.id,'superseded',user,'全部零件已退回并由修订单替代，自动移入回收站',parent.applicantId !== user.id,at);
    }
  }
  function update(user,id,input) {
    const current=batch(user,id), lines=new Map(current.lines.map(row=>[row.id,row]));
    if(!Array.isArray(input.results)||!input.results.length||input.results.length>1000) fail(400,'请先选择本批要处理的报价回执。');
    const seen=new Set(),at=now();
    for(const result of input.results) {
      const row=lines.get(result?.itemId);
      if(!row||seen.has(row.id)) fail(400,'回执包含重复零件或其他批次的零件。');
      seen.add(row.id);
      if(row.requestTrashedAt) fail(409,'该零件所属采购单已移入回收站，请刷新报价批次。');
      if(row.state!==result.expectedState || !['pending','issue'].includes(row.state) || requestHeader(user,row.requestId).state!=='approved') fail(409,'零件状态已变化，请刷新报价批次。');
      if(result.operation==='cancel' && row.state==='pending') {
        db.prepare("UPDATE pc_quote_lines SET state='cancelled' WHERE batch_id=? AND item_id=?").run(id,row.id);
        logEvent(row.requestId,'quote_cancel',user,row.name,false,at);continue;
      }
      const note=text(result.reason ?? row.reason,'供应商反馈',2400);
      const price=text(result.activityPrice,'活动单价',20);
      if(price && (!/^\d+(?:\.\d{1,2})?$/.test(price) || Number(price)<=0)) fail(400,'请输入有效的铨洲活动单价。');
      const reason=[note,price?'活动单价 ¥'+price:''].filter(Boolean).join(' · ');
      const verdict=result.verdict || quoteVerdict(note,price);
      if(!['pass','issue'].includes(verdict)) fail(400,'回执没有明确结果，请核对铨洲页面后选择结果。');
      if(verdict==='issue'&&!reason) fail(400,'请填写零件问题或铨洲显示的活动单价。');
      if(verdict==='issue' && input.returnIssues===true) returnPart(user,id,row,reason,at);
      else {
        db.prepare('UPDATE pc_quote_lines SET state=?,reason=? WHERE batch_id=? AND item_id=?').run(verdict,reason,id,row.id);
        logEvent(row.requestId,'quote_result',user,`${row.name} · ${verdict==='pass'?'通过':'待退回'} ${reason}`,false,at);
      }
    }
    return batch(user,id);
  }
  return {create,batch,update};
}
