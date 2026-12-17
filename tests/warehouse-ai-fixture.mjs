import { once } from 'node:events';
import { createServer as createNetServer } from 'node:net';

const reservation = createNetServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const port = reservation.address().port;
await new Promise(done => reservation.close(done));
const origin = `http://127.0.0.1:${port}`;
Object.assign(process.env, { NODE_ENV: 'test', AUTH_PROVIDER: 'local', HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin });
const { server } = await import('../server.mjs');
const { db } = await import('../backend/store.mjs');
if (!server.listening) await once(server, 'listening');

process.on('message', async message => {
  if (message === 'stop') {
    server.close(() => { db.close(); process.disconnect(); });
    server.closeAllConnections();
    return;
  }
  if (message?.seed) {
    try {
      const { userId, items } = message.seed;
      const requestId = 'request-ai-fixture';
      db.prepare("INSERT OR IGNORE INTO pc_teams(id,name) VALUES('mechanical','机械组')").run();
      db.prepare("INSERT OR REPLACE INTO pc_requests(id,title,team_id,applicant_id,notes,state,tracking_number,created_at,updated_at) VALUES(?,?,?,?,?,'draft',?,?,?)")
        .run(requestId, 'AI 识别测试采购单', 'mechanical', userId, 'fixture', 'SF1234567890', new Date().toISOString(), new Date().toISOString());
      const itemIds = [];
      for (const item of items) {
        itemIds.push(item.id);
        if (item.fileId) {
          db.prepare("INSERT OR IGNORE INTO pc_files(id,owner_id,name,size,sha256,created_at) VALUES(?,?,?,?,?,?)")
            .run(item.fileId, userId, `${item.name}.STEP`, 100, 'fixture', new Date().toISOString());
          db.prepare('UPDATE pc_files SET has_thumb=1,dimensions=? WHERE id=?').run(item.dimensions, item.fileId);
        }
        db.prepare("INSERT OR REPLACE INTO pc_items(id,request_id,ordinal,kind,name,spec,quantity,unit,unit_price_cents,url,material,process,file_id,drawing_file_id,threads,category,discipline,vendor,note,plain_holes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(item.id, requestId, item.ordinal, item.kind || 'standard', item.name, item.spec || '', item.quantity || 1, item.unit || '件', 1, '', item.material || '', item.process || '', item.fileId || null, null, '[]', '', '', item.vendor || '', item.note || '', '[]');
        if (item.meta) db.prepare('UPDATE pc_items SET meta=? WHERE id=?').run(JSON.stringify(item.meta),item.id);
      }
      const at = new Date().toISOString();
      db.prepare("INSERT INTO pc_parcels(id,request_id,tracking_number,stage,created_by,created_at,updated_at) VALUES('box',?,?,'arrived',?,?,?)")
        .run(requestId,'SF1234567890',userId,at,at);
      for (const item of items.filter(i => i.inBox)) {
        db.prepare("INSERT INTO pc_parcel_items(parcel_id,item_id) VALUES('box',?)").run(item.id);
      }
      db.prepare("UPDATE pc_requests SET state='ordered',updated_at=? WHERE id=?").run(new Date().toISOString(), requestId);
      process.send({ seeded: { requestId, itemIds } });
    } catch (error) { process.send({ seedError: String(error?.stack || error) }); }
  }
});
process.send(origin);
