import writeExcelFile from 'write-excel-file/node';
import {
  Document, ExternalHyperlink, HeadingLevel, Packer, PageOrientation, Paragraph,
  Table, TableCell, TableLayoutType, TableRow, TextRun, WidthType
} from 'docx';

export const reportTypes = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};

const labels = {submitted:'待组长审核', approved:'待总负责人审批', rejected:'已退回', ordered:'待入库', received:'已到货待入库', stocked:'已入库'};
const cncLabels = {submitted:'待组长批', approved:'待CNC负责人批', rejected:'已退回', ordered:'加工中', received:'待入库', stocked:'已入库'};
const stateLabel = row => (row.requestKind === 'cnc' ? cncLabels[row.state] : labels[row.state]) || row.state;
const date = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai'});
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false, timeZone:'Asia/Shanghai'
});
const money = cents => (cents / 100).toFixed(2);
const amount = row => row.quantity * row.unitPriceCents;
const inboundTime = value => value && Number.isFinite(Date.parse(value)) ? dateTime.format(new Date(value)) : '';
const inboundStatus = row => row.receivedAt
  ? '已入库'
  : row.requestKind === 'cnc'
    ? (row.state === 'received' ? '待入库' : row.state === 'ordered' ? '加工中' : '未入库')
    : (['ordered', 'received'].includes(row.state) ? '待入库' : '未入库');
const cncChannelLabel = channel => channel === 'inhouse'
  ? '找李然加工（队内）'
  : channel === 'quanzhou'
    ? '发铨洲（优先6.8活动）'
    : 'CNC 加工';
const channelLabel = row => row.requestKind === 'cnc'
  ? `CNC · ${cncChannelLabel(row.cncChannel)}`
  : row.procurementChannel === 'public_account'
    ? '走公账'
    : row.procurementChannel === 'agency'
      ? '走公司代理'
      : '未区分';
const invoiceStatus = row => {
  if (row.requestKind === 'cnc' || row.procurementChannel !== 'public_account') return '—';
  const count = Number(row.invoiceCount || 0);
  if (count > 0) return `已传 ${count} 份`;
  return ['approved', 'ordered', 'received', 'stocked'].includes(row.state) ? '待补发票' : '审批后上传';
};
const columns = [
  ['所属组',16], ['申请人',16], ['申请日期',15], ['采购批次',27], ['采购分支',14], ['公账发票',14], ['状态',20], ['物料',25],
  ['规格',31], ['单件备注',28], ['数量',12], ['单位',9], ['预算单价（元）',18], ['预算金额（元）',18],
  ['入库状态',14], ['入库人',16], ['入库时间',20], ['库位',18],
  ['购买链接',46], ['采购类别',16], ['厂商 / 渠道',18], ['工艺',18], ['材料',18], ['申请说明',32], ['申请编号',40]
];

async function spreadsheet(rows) {
  const heading = columns.map(([value]) => ({value, fontWeight:'bold', backgroundColor:'#244661', textColor:'#FFFFFF'}));
  const currency = value => ({type:Number, value:value / 100, format:'#,##0.00'});
  const data = rows.map(row => [
    row.teamName, row.applicantName, date.format(new Date(row.createdAt)), row.title, channelLabel(row), invoiceStatus(row), stateLabel(row),
    row.name, row.spec, row.note || '', row.quantity, row.unit, currency(row.unitPriceCents), currency(amount(row)),
    inboundStatus(row), row.receivedBy || '', inboundTime(row.receivedAt), row.stockLocation || '',
    row.url, row.category, row.vendor || '', row.process, row.material, row.notes, row.requestId
  ]);
  const amountCol = columns.findIndex(([name]) => name === '预算金额（元）');
  const total = columns.map((_, idx) => (idx === 0 ? '预算合计' : idx === amountCol ? currency(rows.reduce((sum, row) => sum + amount(row), 0)) : null));
  return writeExcelFile([heading, ...data, total], {
    sheet:'采购汇总', columns:columns.map(([,width]) => ({width})), stickyRowsCount:1, orientation:'landscape'
  }).toBuffer();
}

function paragraph(text, options = {}) {
  return new Paragraph({children:[new TextRun({text:String(text ?? '')})], ...options});
}

function tableCell(value, header = false) {
  const children = value instanceof Paragraph ? [value] : [paragraph(value)];
  return new TableCell({children, ...(header ? {shading:{fill:'DAE7EF'}} : {})});
}

function itemTable(items) {
  const widths = [1050,1700,1900,1750,850,1050,1150,1650,1750,1300];
  const titles = ['采购类别','物料','规格','单件备注','数量','预算单价（元）','预算金额（元）','厂商 / 工艺 / 材料','入库情况','购买链接'];
  const header = new TableRow({tableHeader:true, children:titles.map(title => tableCell(title, true))});
  const lines = items.map(item => {
    const link = item.url ? new Paragraph({children:[new ExternalHyperlink({link:item.url,
      children:[new TextRun({text:'打开商品链接',style:'Hyperlink'})]})]}) : '';
    const inboundText = item.receivedAt
      ? [item.receivedBy ? '入库人：' + item.receivedBy : '已入库', inboundTime(item.receivedAt), item.stockLocation ? '库位 ' + item.stockLocation : ''].filter(Boolean).join(' · ')
      : inboundStatus(item);
    return new TableRow({children:[item.category, item.name, item.spec, item.note || '', String(item.quantity) + ' ' + item.unit,
      money(item.unitPriceCents), money(amount(item)), [item.vendor,item.process,item.material].filter(Boolean).join(' / '), inboundText, link].map(value => tableCell(value))});
  });
  return new Table({width:{size:100,type:WidthType.PERCENTAGE}, layout:TableLayoutType.FIXED, columnWidths:widths, rows:[header,...lines]});
}

async function document(rows) {
  const batches = Map.groupBy(rows, row => row.requestId);
  const children = [paragraph('采购汇总表', {heading:HeadingLevel.TITLE}),
    paragraph('共 ' + batches.size + ' 个申请批次，' + rows.length + ' 条物料明细，预算合计 ' +
      money(rows.reduce((sum,row) => sum + amount(row), 0)) + ' 元。')];
  if (!rows.length) children.push(itemTable([]));
  for (const items of batches.values()) {
    const request = items[0];
    const stockedItems = items.filter(row => row.receivedAt);
    const actors = [...new Set(stockedItems.map(row => row.receivedBy).filter(Boolean))];
    const stockSummary = stockedItems.length
      ? `已入库 ${stockedItems.length}/${items.length} 项${actors.length ? `（入库人：${actors.join('、')}）` : ''}`
      : '';
    const branchSummary = request.requestKind === 'cnc'
      ? `CNC 加工 · ${cncChannelLabel(request.cncChannel)}`
      : request.procurementChannel === 'public_account'
        ? `走公账（发票：${invoiceStatus(request)}）`
        : request.procurementChannel === 'agency'
          ? '走公司代理'
          : '';
    children.push(paragraph(request.teamName + ' · ' + request.title, {heading:HeadingLevel.HEADING_2, keepNext:true}),
      paragraph([request.applicantName, date.format(new Date(request.createdAt)), branchSummary, stateLabel(request), stockSummary,
        '小计 ' + money(items.reduce((sum,row) => sum + amount(row),0)) + ' 元'].filter(Boolean).join('   |   '), {keepNext:true}));
    if (request.notes) children.push(paragraph(request.notes));
    children.push(itemTable(items));
  }
  const doc = new Document({styles:{default:{document:{run:{font:'Microsoft YaHei',size:19},
    paragraph:{spacing:{after:70}}}}}, sections:[{properties:{page:{
      size:{orientation:PageOrientation.LANDSCAPE, width:11906, height:16838},
      margin:{top:800,bottom:800,left:900,right:900}
    }}, children}]});
  return Packer.toBuffer(doc);
}

export function makeProcurementReport(format, rows) {
  return format === 'xlsx' ? spreadsheet(rows) : document(rows);
}
